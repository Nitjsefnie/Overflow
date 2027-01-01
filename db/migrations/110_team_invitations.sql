-- Open invitations only.
create table team_invitations (
  team_id uuid not null references teams (id),
  user_id uuid not null references users (id),
  invited_at timestamp with time zone not null default now(),
  primary key (team_id, user_id)
);

create index team_invitations_user_idx on team_invitations (user_id, invited_at);
