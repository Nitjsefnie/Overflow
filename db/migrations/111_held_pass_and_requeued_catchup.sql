-- The full pass this job still owes.
alter table repository_reconciliation_jobs add column sweep_held_until timestamptz;
alter table reconciliation_sweep_catchups add column requeued boolean not null default false;
update reconciliation_sweep_catchups as catchup set requeued = true
where state = 'pending' and updated_at > created_at
  and exists (select from repository_reconciliation_evidence as evidence where evidence.repository_id = catchup.repository_id);
