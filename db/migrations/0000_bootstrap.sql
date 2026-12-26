-- Runs before the tables: the extension for case-insensitive emails, the app schema, and the ticket number default.
create extension if not exists citext;
--> statement-breakpoint
create schema if not exists app;
--> statement-breakpoint
create sequence if not exists public.ticket_no_seq;
--> statement-breakpoint
-- greatest(): plain lpad(..., 4) truncates, so ticket 10000 would become NP-1000 and collide
create or replace function app.next_ticket_no() returns text language sql volatile as $$
  select 'NP-' || lpad(n::text, greatest(4, length(n::text)), '0') from nextval('public.ticket_no_seq') n
$$;
