import { Kind, parse, print, valueFromASTUntyped, visit, type DocumentNode, type FieldNode, type FragmentDefinitionNode, type OperationDefinitionNode, type SelectionSetNode } from 'graphql';
import { SHA_RE, type MergeCall, type Need } from './policy.js';

/**
 * The GraphQL half of the GitHub policy (docs/system/self-hosted-cloud.md §2.5;
 * §16 S4 checks 10, 13, 14). Queries read with a token that sees one repo.
 * Mutations are default deny by root field. What is forwarded is what was
 * judged: the parsed operation printed again, never the sender's text, so two
 * parsers cannot disagree about what it says.
 */

export type GraphqlVerdict =
  | { ok: true; operation: 'query' | 'mutation'; body: { query: string; variables: Record<string, unknown>; operationName?: string }; fields: string[]; needs: Need[]; merge?: MergeCall }
  | { ok: false; reason: string; fields: string[] };

const MAX_QUERY = 200_000;

/** Mutations that change no branch and can merge nothing. */
const PLAIN = new Set([
  'addAssigneesToAssignable',
  'addComment',
  'addLabelsToLabelable',
  'addPullRequestReviewComment',
  'addPullRequestReviewThread',
  'addPullRequestReviewThreadReply',
  'addReaction',
  'closeIssue',
  'closePullRequest',
  'convertPullRequestToDraft',
  'createIssue',
  'createPullRequest',
  'deleteIssueComment',
  // These two only cancel a merge that would happen later (§2.5).
  'dequeuePullRequest',
  'disablePullRequestAutoMerge',
  'markPullRequestReadyForReview',
  'minimizeComment',
  'removeAssigneesFromAssignable',
  'removeLabelsFromLabelable',
  'removeReaction',
  'reopenIssue',
  'reopenPullRequest',
  'replaceActorsForAssignable',
  'requestReviews',
  'requestReviewsByLogin',
  'unminimizeComment',
  'unresolveReviewThread',
  'updateIssue',
  'updateIssueComment',
  'updatePullRequestReview',
  'updatePullRequestReviewComment',
]);

/** No commit message or author: the card shows neither, so GitHub writes them. */
const MERGE_INPUT = new Set(['pullRequestId', 'expectedHeadOid', 'mergeMethod', 'clientMutationId']);

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A repeated argument, object field or variable: one server takes the first, another the last. */
function repeated(doc: DocumentNode): string | null {
  let found: string | null = null;
  const unique = (what: string, names: string[]) => {
    if (new Set(names).size !== names.length) found = what;
  };
  visit(doc, {
    Field: (n) => unique('argument', (n.arguments ?? []).map((a) => a.name.value)),
    ObjectValue: (n) => unique('input field', n.fields.map((f) => f.name.value)),
    OperationDefinition: (n) => unique('variable', (n.variableDefinitions ?? []).map((v) => v.variable.name.value)),
  });
  return found;
}

function rootFields(set: SelectionSetNode, fragments: Map<string, FragmentDefinitionNode>, open: Set<string>, out: FieldNode[]): boolean {
  for (const s of set.selections) {
    if (out.length > 50) return false;
    if (s.kind === Kind.FIELD) out.push(s);
    else if (s.kind === Kind.INLINE_FRAGMENT) {
      if (!rootFields(s.selectionSet, fragments, open, out)) return false;
    } else {
      const name = s.name.value;
      const fragment = fragments.get(name);
      if (!fragment || open.has(name)) return false;
      open.add(name);
      if (!rootFields(fragment.selectionSet, fragments, open, out)) return false;
      open.delete(name);
    }
  }
  return true;
}

/** The fragments the operation reaches, in the order first used. */
function usedFragments(op: OperationDefinitionNode, fragments: Map<string, FragmentDefinitionNode>): FragmentDefinitionNode[] | null {
  const used = new Map<string, FragmentDefinitionNode>();
  const queue: (OperationDefinitionNode | FragmentDefinitionNode)[] = [op];
  let missing = false;
  for (let i = 0; i < queue.length; i++) {
    visit(queue[i]!, {
      FragmentSpread: (n) => {
        const name = n.name.value;
        if (used.has(name)) return;
        const fragment = fragments.get(name);
        if (!fragment) {
          missing = true;
          return;
        }
        used.set(name, fragment);
        queue.push(fragment);
      },
    });
  }
  return missing ? null : [...used.values()];
}

/** `POST /graphql`'s body. */
export function graphqlVerdict(body: unknown): GraphqlVerdict {
  const no = (reason: string, fields: string[] = []): GraphqlVerdict => ({ ok: false, reason, fields });
  if (!isObject(body) || typeof body.query !== 'string') return no('one GraphQL operation per request (no batches)');
  if (body.query.length > MAX_QUERY) return no('the GraphQL document is too large');
  if (body.variables !== undefined && body.variables !== null && !isObject(body.variables)) return no('GraphQL variables must be an object');
  if (body.operationName !== undefined && body.operationName !== null && typeof body.operationName !== 'string') return no('operationName must be a string');
  let doc: DocumentNode;
  try {
    doc = parse(body.query, { maxTokens: 30_000, noLocation: true });
  } catch {
    return no('the GraphQL document did not parse');
  }
  const twice = repeated(doc);
  if (twice) return no(`a repeated GraphQL ${twice}`);
  const fragments = new Map<string, FragmentDefinitionNode>();
  const operations: OperationDefinitionNode[] = [];
  for (const d of doc.definitions) {
    if (d.kind === Kind.OPERATION_DEFINITION) operations.push(d);
    else if (d.kind === Kind.FRAGMENT_DEFINITION && !fragments.has(d.name.value)) fragments.set(d.name.value, d);
    else return no('only operations and uniquely named fragments may be sent');
  }
  const wanted = typeof body.operationName === 'string' && body.operationName !== '' ? body.operationName : null;
  const matching = wanted ? operations.filter((o) => o.name?.value === wanted) : operations;
  if (matching.length !== 1) return no('the request must name exactly one operation');
  const op = matching[0]!;
  if (op.operation === 'subscription') return no('subscriptions are not carried');
  const used = usedFragments(op, fragments);
  const roots: FieldNode[] = [];
  if (!used || !rootFields(op.selectionSet, fragments, new Set(), roots)) return no('a GraphQL fragment is missing, circular or too large');
  // What is judged and what is forwarded are one object: the declared variables, by their own
  // names. It has no prototype, so a key like `__proto__` is a key and cannot answer for another.
  const sent = isObject(body.variables) ? body.variables : {};
  const variables = Object.create(null) as Record<string, unknown>;
  for (const v of op.variableDefinitions ?? []) {
    const name = v.variable.name.value;
    if (Object.hasOwn(sent, name)) variables[name] = sent[name];
  }
  // A description is printed ahead of the operation; GitHub needs none, so none is sent.
  const bare = [op, ...used].map((d) => ({ ...d, description: undefined }));
  const forward = { query: print({ kind: Kind.DOCUMENT, definitions: bare }), variables, ...(wanted ? { operationName: wanted } : {}) };
  const fields = roots.map((f) => f.name.value);
  if (op.operation === 'query') return { ok: true, operation: 'query', body: forward, fields, needs: [] };

  // Variables the request does not set take the operation's defaults, as GitHub would apply them.
  const effective = Object.create(null) as Record<string, unknown>;
  for (const v of op.variableDefinitions ?? []) {
    const name = v.variable.name.value;
    if (name in variables) effective[name] = variables[name];
    else if (v.defaultValue) effective[name] = valueFromASTUntyped(v.defaultValue);
  }
  const inputOf = (field: FieldNode): Record<string, unknown> | null => {
    const args = field.arguments ?? [];
    if (args.length !== 1 || args[0]!.name.value !== 'input') return null;
    const value = valueFromASTUntyped(args[0]!.value, effective);
    return isObject(value) ? value : null;
  };

  const needs: Need[] = [];
  let merge: MergeCall | undefined;
  for (const field of roots) {
    const name = field.name.value;
    if (name === '__typename') continue;
    if (PLAIN.has(name)) continue;
    const input = inputOf(field);
    if (!input) return no(`${name} needs one input argument`, fields);
    switch (name) {
      case 'addPullRequestReview':
      case 'submitPullRequestReview':
        if (input.event === 'APPROVE') return no('a cloud agent does not approve pull requests', fields);
        break;
      // Each can clear what a pending auto-merge waits for (conversations to resolve).
      case 'resolveReviewThread':
      case 'deletePullRequestReview':
      case 'deletePullRequestReviewComment':
        needs.push({ kind: 'no-auto-merge' });
        break;
      case 'updatePullRequest':
        // An approval names the base it was for, and GitHub's merge cannot be held to it.
        if (input.baseRefName != null) return no('a cloud agent does not change a pull request’s base: close it and open one against the other branch', fields);
        break;
      case 'updatePullRequestBranch':
        if (typeof input.pullRequestId !== 'string') return no('updatePullRequestBranch needs pullRequestId', fields);
        needs.push({ kind: 'pr-head-write', pr: null, prNodeId: input.pullRequestId });
        break;
      case 'mergePullRequest': {
        if (roots.length !== 1) return no('a merge is sent on its own, one per request', fields);
        const extra = Object.keys(input).find((k) => input[k] != null && !MERGE_INPUT.has(k));
        if (extra) return no(`a merge may not set ${extra}: GitHub writes the merge commit`, fields);
        const { pullRequestId, expectedHeadOid, mergeMethod = 'MERGE' } = input;
        if (typeof pullRequestId !== 'string') return no('mergePullRequest needs pullRequestId', fields);
        if (typeof expectedHeadOid !== 'string' || !SHA_RE.test(expectedHeadOid)) return no('a merge must say which commit it merges: set expectedHeadOid (gh pr merge --match-head-commit <sha>)', fields);
        if (mergeMethod !== 'MERGE' && mergeMethod !== 'SQUASH' && mergeMethod !== 'REBASE') return no('unknown mergeMethod', fields);
        merge = { pr: null, prNodeId: pullRequestId, headSha: expectedHeadOid, method: mergeMethod.toLowerCase() as MergeCall['method'] };
        break;
      }
      case 'enablePullRequestAutoMerge':
        return no('auto-merge merges later, without a check of what was approved: merge now with gh pr merge --match-head-commit <sha>, or the person merges on GitHub', fields);
      case 'enqueuePullRequest':
        return no('a merge queue merges later, without a check of what was approved: the person merges this one on GitHub', fields);
      default:
        return no(`the ${name} mutation is not something a cloud agent may do`, fields);
    }
  }
  return { ok: true, operation: 'mutation', body: forward, fields, needs, ...(merge ? { merge } : {}) };
}
