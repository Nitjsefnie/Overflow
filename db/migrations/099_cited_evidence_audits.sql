alter table calibration_audits
  alter column sample_started_at drop not null,
  alter column sample_ended_at drop not null,
  alter column settled_sample_size drop not null,
  add column cited_records jsonb,
  add constraint calibration_audits_evidence_check check (
    (
      cited_records is null
      and sample_started_at is not null
      and sample_ended_at is not null
      and settled_sample_size is not null
    )
    or (
      cited_records is not null
      and jsonb_typeof(cited_records) = 'array'
      and cited_records <> '[]'::jsonb
      and sample_started_at is null
      and sample_ended_at is null
      and settled_sample_size is null
      and repository_id is null
      and cohort_definition = '{}'::jsonb
      and cohort_statistics = '{}'::jsonb
    )
  );

create or replace function reject_calibration_audit_snapshot_change()
returns trigger
language plpgsql
as $$
begin
  if new.account_id is distinct from old.account_id
    or new.repository_id is distinct from old.repository_id
    or new.reporter_id is distinct from old.reporter_id
    or new.sample_started_at is distinct from old.sample_started_at
    or new.sample_ended_at is distinct from old.sample_ended_at
    or new.settled_sample_size is distinct from old.settled_sample_size
    or new.prior_enforcement_state is distinct from old.prior_enforcement_state
    or new.cohort_definition is distinct from old.cohort_definition
    or new.cohort_statistics is distinct from old.cohort_statistics
    or new.cited_records is distinct from old.cited_records then
    raise exception 'Calibration audit snapshot is immutable';
  end if;

  return new;
end;
$$;

drop trigger calibration_audits_snapshot_immutable on calibration_audits;
create trigger calibration_audits_snapshot_immutable
before update of account_id, repository_id, reporter_id, sample_started_at, sample_ended_at,
  settled_sample_size, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
on calibration_audits
for each row
execute function reject_calibration_audit_snapshot_change();
