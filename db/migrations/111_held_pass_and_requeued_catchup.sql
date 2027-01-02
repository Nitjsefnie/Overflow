-- Until when the sweep request budget holds the full pass this job owes; the job may fold deliveries meanwhile.
alter table repository_reconciliation_jobs add column sweep_held_until timestamptz;

-- True once a completed catch-up was queued again, so it may leave the queue without another full pass.
alter table reconciliation_sweep_catchups add column requeued boolean not null default false;
update reconciliation_sweep_catchups as catchup set requeued = true
where state = 'pending' and updated_at > created_at
  and exists (select from repository_reconciliation_evidence as evidence where evidence.repository_id = catchup.repository_id);
