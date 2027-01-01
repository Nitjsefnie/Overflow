alter table repository_reconciliation_evidence_facts
  add column raw_diff text,
  add column proof_sha256 text;

-- As src/lib/fold/diff-fingerprint.ts: 'n' makes ^ and $ match at line feeds only.
update repository_reconciliation_evidence_facts
set raw_diff = payload->>'rawDiff',
  proof_sha256 = encode(sha256(convert_to(regexp_replace(payload->>'rawDiff',
    '^index ([0-9a-f]{1,4})[0-9a-f]*\.\.([0-9a-f]{1,4})[0-9a-f]*((?: [0-7]+)?)$', 'index \1..\2\3', 'gn'), 'UTF8')), 'hex'),
  payload = payload - 'rawDiff'
where kind = 'pull_request';

update repository_reconciliation_evidence set format_version = 5 where format_version = 4;
