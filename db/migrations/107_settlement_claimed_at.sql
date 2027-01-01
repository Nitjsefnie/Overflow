alter table settlements add column claimed_at timestamp with time zone;
-- GitLab links store no date; they stay null.
update settlements
set claimed_at = users.created_at
from users
where users.id = settlements.creditor_id
  and settlements.provider = 'github'
  and settlements.status = 'SETTLED'
  and users.created_at > settlements.created_at;
