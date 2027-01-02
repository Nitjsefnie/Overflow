-- As evidence-facts.ts: '' marks a diff the forge refused.
update repository_reconciliation_evidence_facts as fact set raw_diff = null
where raw_diff <> '' and not exists (
  select from closed_pr_dispute_requests as dispute join pull_requests on pull_requests.id in (dispute.pull_request_id, dispute.landed_pull_request_id)
  where pull_requests.repository_id = fact.repository_id and pull_requests.github_pull_request_id::text = fact.subject_key);
