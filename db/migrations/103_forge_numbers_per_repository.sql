-- A forge's number is unique only inside its repository. The previous release needs the global keys kept here.
create sequence gitlab_repository_ids as bigint minvalue 4503599627370496 maxvalue 9007199254740991;

alter table issues add constraint issues_repository_github_issue_unique unique (repository_id, github_issue_id);
alter table pull_requests
  add constraint pull_requests_repository_github_pull_request_unique unique (repository_id, github_pull_request_id);
alter table review_rounds drop constraint review_rounds_github_review_id_key;

alter table registered_repositories drop constraint registered_repositories_github_webhook_id_key;
create unique index registered_repositories_webhook_unique
  on registered_repositories (provider, coalesce(instance_url, ''), github_webhook_id);
