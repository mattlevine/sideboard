import { describe, expect, it } from 'vitest';
import { cloudQueryProblem, readOnlyQuery } from './query-statement.js';

const MANY = 'it holds more than one statement';
const OPEN = 'a quote or a comment in it is never closed';

describe('a query the cloud sends', () => {
  it.each([
    'select 1',
    'select 1;',
    // Space after the line that ends a string: each character is read past.
    "select 'ok'\n  from orders",
    "select 'ok'\r\n  from orders",
    'select 1;  ;\n-- the end\n/* and ; this */',
    '  -- what; this is\n  select count(*) from orders',
    "select ';' as a, 'it''s; fine' as b",
    'select "a;b", "c"";d" from t',
    'select $$ ; delete from t $$',
    'select $tag$ ; $$ ; $tag$ as x',
    "select E'a\\';b' as x",
    "select e'a\\\\' as x",
    "select 'a\\' as x",
    'select /* outer /* inner ; */ still ; */ 1',
    'select a$b, a$$ from t',
    'select $1',
    "select E'a'\n'b\\';c'",
    'with x as (select 1) select * from x',
  ])('takes one statement: %s', (sql) => {
    expect(cloudQueryProblem(sql)).toBeNull();
  });

  it.each([
    'select 1; delete from t',
    'select 1;commit;delete from t',
    "select 'a\\'; delete from t",
    'select a$$; delete from t',
    'select 1$$;$$; delete from t',
    "select E'a'\n'\\''; commit; select 'x'",
    'select 1 --\n; drop table t',
    'select 1 -- a\r; drop table t',
    'select /* */ 1; /* */ delete from t',
    'select 1 +--;\n; delete from t',
  ])('refuses more than one: %j', (sql) => {
    expect(cloudQueryProblem(sql)).toBe(MANY);
  });

  it.each(["select 'a", 'select "a', 'select $$a', 'select /* a', 'select /* /* a */', "select E'a\\'"])('refuses what never closes: %s', (sql) => {
    expect(cloudQueryProblem(sql)).toBe(OPEN);
  });

  it.each(['table t', 'values (1)', 'show server_version', 'explain select 1', '  SELECT 1', '((select 1) union (select 2))'])('takes a read: %s', (sql) => {
    expect(cloudQueryProblem(sql)).toBeNull();
  });

  it.each(["copy t to program 'x'", 'commit', 'prepare p as delete from t', 'do $$ begin end $$', 'set role x', 'notify c', '/* select */ delete from t', 'selectx 1', '"select" 1', "'x'"])(
    'refuses one that does not begin as a read: %s',
    (sql) => {
      expect(cloudQueryProblem(sql)).toBe('it does not begin with select, with, values, table, show or explain');
    },
  );

  it('refuses one with nothing in it', () => {
    expect(cloudQueryProblem('  -- nothing\n;')).toBe('it is empty');
  });

  it('sends the approved text whole, after what keeps it from writing', () => {
    expect(readOnlyQuery('select 1 -- all')).toBe(
      "set transaction read only;\nselect 1 where (1 / (current_setting('transaction_read_only') = 'on' and current_setting('standard_conforming_strings') = 'on')::int) = 0;\nselect 1 -- all",
    );
  });
});
