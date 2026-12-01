import { describe, expect, it } from 'vitest';
import {
  cursorFallbackModelId,
  cursorModelsFromUnavailableError,
  fitCursorModelToCatalog,
  isCursorModelUnavailableError,
  nextCursorModelStep,
  type CursorCatalogModel,
} from './cursor-model-fallback.js';
import { buildCursorModelSelection } from './cursor-model-selection.js';

/** Grok Build Plus: no Auto, no third-party, first-party at fixed settings. */
const PLUS: CursorCatalogModel[] = [
  { id: 'grok-4.7', displayName: 'Grok 4.7', parameters: [] },
  { id: 'composer-2.5', displayName: 'Composer 2.5', parameters: [] },
];

/** A paid tier that lists params per model. */
const PREMIUM: CursorCatalogModel[] = [
  { id: 'default', displayName: 'Auto' },
  {
    id: 'grok-4.7',
    displayName: 'Grok 4.7',
    parameters: [
      { id: 'context', values: [{ value: '256k' }, { value: '500k' }] },
      {
        id: 'reasoning_effort',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
      { id: 'fast', values: [{ value: 'true' }, { value: 'false' }] },
    ],
  },
  {
    id: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    aliases: ['opus'],
    parameters: [
      { id: 'effort', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
    ],
  },
];

describe('fitCursorModelToCatalog', () => {
  it('leaves the request alone without a catalog', () => {
    const req = buildCursorModelSelection(null, { fast: false });
    expect(fitCursorModelToCatalog(req, null)).toEqual({ selection: req, notice: null });
    expect(fitCursorModelToCatalog(req, [])).toEqual({ selection: req, notice: null });
  });

  it('moves Auto to a first-party model when the plan has no Auto', () => {
    const fit = fitCursorModelToCatalog(buildCursorModelSelection(null, { fast: false }), PLUS);
    expect(fit.selection).toEqual({ id: 'grok-4.7' });
    expect(fit.notice).toMatch(/Auto is not on this account's plan — this turn uses Grok 4\.7/);
  });

  it('moves a third-party pin to a first-party model on Plus', () => {
    const fit = fitCursorModelToCatalog(
      buildCursorModelSelection('claude-opus-5-5', { effort: 'high', fast: false }),
      PLUS,
    );
    expect(fit.selection).toEqual({ id: 'grok-4.7' });
    expect(fit.notice).toContain('claude-opus-5-5');
  });

  it('drops params a fixed-settings model does not list', () => {
    const fit = fitCursorModelToCatalog(
      buildCursorModelSelection('composer-2.5', { effort: 'high', fast: false }),
      PLUS,
    );
    expect(fit.selection).toEqual({ id: 'composer-2.5' });
    expect(fit.notice).toMatch(/does not offer effort=high on this plan/);
  });

  it('drops the default fast=false silently', () => {
    const fit = fitCursorModelToCatalog(
      buildCursorModelSelection('composer-2.5', { fast: false }),
      PLUS,
    );
    expect(fit).toEqual({ selection: { id: 'composer-2.5' }, notice: null });
  });

  it('keeps params the catalog lists, without a notice', () => {
    const fit = fitCursorModelToCatalog(
      buildCursorModelSelection('grok-4.7', { effort: 'high', fast: false }),
      PREMIUM,
    );
    expect(fit).toEqual({
      selection: {
        id: 'grok-4.7',
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'false' },
        ],
      },
      notice: null,
    });
  });

  it('renames effort to the catalog id and clamps to the highest offered value', () => {
    const fit = fitCursorModelToCatalog(
      { id: 'opus', params: [{ id: 'reasoning_effort', value: 'max' }] },
      PREMIUM,
    );
    expect(fit.selection).toEqual({
      id: 'claude-opus-5-5',
      params: [{ id: 'effort', value: 'high' }],
    });
  });

  it('clamps effort to the fixed value a Plus catalog lists, and says so', () => {
    // Shape returned by a live Grok Build Plus key on 2026-12-01.
    const live: CursorCatalogModel[] = [
      {
        id: 'grok-4.7',
        displayName: 'Grok 4.7',
        parameters: [
          { id: 'context', values: [{ value: '256k' }] },
          { id: 'reasoning_effort', values: [{ value: 'medium' }] },
          { id: 'fast', values: [{ value: 'false' }] },
        ],
      },
    ];
    const fit = fitCursorModelToCatalog(
      buildCursorModelSelection('grok-4.7', { effort: 'high', fast: false }),
      live,
    );
    expect(fit.selection.params).toEqual([
      { id: 'context', value: '256k' },
      { id: 'reasoning_effort', value: 'medium' },
      { id: 'fast', value: 'false' },
    ]);
    expect(fit.notice).toMatch(/reasoning_effort=high \(uses medium\)/);
    const auto = fitCursorModelToCatalog(buildCursorModelSelection(null, { fast: false }), live);
    expect(auto.selection).toEqual({ id: 'grok-4.7', params: [{ id: 'fast', value: 'false' }] });
  });

  it('rebuilds the fallback with its own pins (context, fast) instead of the requested model\'s', () => {
    const rebuild = (id: string) => buildCursorModelSelection(id, { effort: 'high', fast: false });
    const fit = fitCursorModelToCatalog(rebuild('default'), PREMIUM.slice(1), rebuild);
    expect(fit.selection).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'reasoning_effort', value: 'high' },
        { id: 'fast', value: 'false' },
      ],
    });
  });

  it('keeps params when the catalog does not describe them', () => {
    const req = buildCursorModelSelection('default', { fast: false });
    expect(fitCursorModelToCatalog(req, PREMIUM).selection).toEqual(req);
  });
});

describe('cursorFallbackModelId', () => {
  it('prefers Auto, then first-party, then the first listed', () => {
    expect(cursorFallbackModelId(PREMIUM)).toBe('default');
    expect(cursorFallbackModelId(PLUS)).toBe('grok-4.7');
    expect(cursorFallbackModelId(PLUS, { exclude: 'grok-4.7' })).toBe('composer-2.5');
    expect(cursorFallbackModelId([{ id: 'gemini-3.1-pro' }])).toBe('gemini-3.1-pro');
    expect(cursorFallbackModelId([{ id: 'x' }], { exclude: 'x' })).toBeNull();
  });
});

describe('nextCursorModelStep', () => {
  const build = (id: string, o: { effort: boolean }) =>
    buildCursorModelSelection(id, { effort: o.effort ? 'high' : null, fast: false });
  const ids = [{ id: 'grok-4.7' }, { id: 'composer-2.5' }];

  it('keeps Sideboard pins first, then the bare model, then another model', () => {
    const start = build('grok-4.7', { effort: true });
    const tried = [start];
    const one = nextCursorModelStep(start, ids, build, tried)!;
    expect(one.selection).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'fast', value: 'false' },
      ],
    });
    tried.push(one.selection);
    const two = nextCursorModelStep(one.selection, ids, build, tried)!;
    expect(two.selection).toEqual({ id: 'grok-4.7' });
    tried.push(two.selection);
    const three = nextCursorModelStep(two.selection, ids, build, tried)!;
    expect(three.selection).toEqual({
      id: 'composer-2.5',
      params: [
        { id: 'effort', value: 'high' },
        { id: 'fast', value: 'false' },
      ],
    });
    expect(three.notice).toMatch(/grok-4\.7 is not on this account's plan — this turn uses composer-2\.5/);
  });

  it('moves straight to another model when the refused one is not listed', () => {
    const start = build('default', { effort: false });
    const step = nextCursorModelStep(start, ids, build, [start])!;
    expect(step.selection).toEqual({
      id: 'grok-4.7',
      params: [
        { id: 'context', value: '256k' },
        { id: 'reasoning_effort', value: 'high' },
        { id: 'fast', value: 'false' },
      ],
    });
  });

  it('stops when every listed model was tried', () => {
    const only = [{ id: 'grok-4.7' }];
    const tried = [build('grok-4.7', { effort: false }), { id: 'grok-4.7' }];
    expect(nextCursorModelStep(tried[1]!, only, build, tried)).toBeNull();
  });
});

describe('isCursorModelUnavailableError', () => {
  it('matches the SDK catalog check and plan refusals', () => {
    expect(
      isCursorModelUnavailableError(
        'Cannot use this model: default. Available models: grok-4.7, composer-2.5. Use Cursor.models.list() to discover valid selections.',
      ),
    ).toBe(true);
    expect(isCursorModelUnavailableError('This model is not available on your plan')).toBe(true);
    expect(isCursorModelUnavailableError('Model claude-opus-5-5 is not included in your subscription')).toBe(
      true,
    );
    expect(isCursorModelUnavailableError('Third-party models require a Premium plan')).toBe(true);
    expect(isCursorModelUnavailableError('Invalid model parameter: fast')).toBe(true);
  });

  it('does not match quota, auth, or tool errors', () => {
    expect(isCursorModelUnavailableError("You've hit your usage limit. Upgrade your plan")).toBe(false);
    expect(isCursorModelUnavailableError('Unauthorized: invalid API key')).toBe(false);
    expect(isCursorModelUnavailableError('The model returned an invalid tool call')).toBe(false);
    expect(isCursorModelUnavailableError("Model Context Protocol server 'linear' not found")).toBe(false);
    expect(isCursorModelUnavailableError("You've reached this month's spend. Upgrade your plan")).toBe(false);
    expect(isCursorModelUnavailableError('')).toBe(false);
  });
});

describe('cursorModelsFromUnavailableError', () => {
  it('reads the available ids from the SDK message', () => {
    expect(
      cursorModelsFromUnavailableError(
        'Cannot use this model: default. Available models: grok-4.7, composer-2.5. Use Cursor.models.list() to discover valid selections.',
      ).map((m) => m.id),
    ).toEqual(['grok-4.7', 'composer-2.5']);
    expect(cursorModelsFromUnavailableError('nope')).toEqual([]);
  });
});
