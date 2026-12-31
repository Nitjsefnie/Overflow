-- No key may span two forge instances.
alter table issues drop constraint issues_github_issue_id_key;
alter table pull_requests drop constraint pull_requests_github_pull_request_id_key;

alter table abandoned_webhook_cleanups drop constraint abandoned_webhook_cleanups_pkey;
create unique index abandoned_webhook_cleanups_webhook_unique
  on abandoned_webhook_cleanups (github_repository_id, provider, coalesce(instance_url, ''), webhook_id);
