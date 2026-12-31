alter table registered_repositories drop constraint registered_repositories_owner_name_key;
create unique index registered_repositories_owner_name_key
  on registered_repositories (owner_name, provider, coalesce(instance_url, ''));
