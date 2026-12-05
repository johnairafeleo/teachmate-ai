-- TeachMate AI - 9: reliable claim/save, infrastructure recovery and safe presentation deletion
-- Design: TASK 005.7.6.4-005.7.6.6, approved in TASK 005.7.6.7. Do not edit after it is applied;
-- fix forward. Requires the CORRECTED 0800 (checked below).
--
-- LOCK ORDER, everywhere: presentation -> document -> extract.
--   * claim, save, return, fail, release, recover, verify lock ONLY their document (then insert the
--     extract), so they can never be part of a cycle with a presentation lock.
--   * presentation deletion and both document-cleanup functions lock the presentation first, with
--     separate statements (a joined FOR UPDATE does not guarantee the order).
--
-- Attempts: the app chooses the attempt token and passes the processing_epoch it read. Entering
-- `processing` (any function, any app version) increments the epoch, so a late duplicate claim can
-- never revive an old token.
--
-- No infrastructure problem makes a token attempt permanent: it goes back to `uploaded` behind a
-- database-checked cooldown (retry_after). Three separate counters: infra_streak (delay only),
-- lost_worker_count and memory_release_count (third and later events: 6 hour cooldown).
--
-- Deletion: svc_begin_presentation_deletion marks every document `deleting` in the same
-- transaction. Every claim/save/return/fail/release/recover/verify of every app version requires
-- another status, so nothing can be saved or restored after that.

do $$
declare v_def text;
begin
  if current_user <> 'postgres' then
    raise exception 'migrations must run as postgres (current_user = %)', current_user;
  end if;
  if to_regprocedure('public.svc_recover_abandoned_processing(uuid,uuid,uuid,text)') is null
     or to_regprocedure('public.svc_fail_unclaimed_document(uuid,uuid,text,smallint,text)') is null
     or to_regprocedure('public.svc_begin_document_cleanup(uuid,uuid,text)') is null
     or to_regprocedure('public.svc_release_document_processing(uuid,uuid,uuid)') is null
     or to_regprocedure('public.svc_fail_document_attempt(uuid,uuid,uuid,text)') is null
     or to_regprocedure('public.svc_save_document_extract_attempt(uuid,uuid,uuid,text,integer,boolean,text)') is null
     or to_regprocedure('public.clear_processing_attempt()') is null then
    raise exception '0900 requires the corrected 0800 migration (functions are missing)';
  end if;
  v_def := pg_get_functiondef('public.svc_fail_document(uuid,uuid,text)'::regprocedure);
  if v_def like '%2 minutes%' or v_def like '%''uploaded''%' or v_def not like '%processing_attempt is null%' then
    raise exception '0900 requires the corrected 0800 migration (unsafe svc_fail_document)';
  end if;
  v_def := pg_get_functiondef('public.svc_begin_document_deletion(uuid,uuid)'::regprocedure);
  if v_def not like '%document is not in a cleanup state%' then
    raise exception '0900 requires the corrected 0800 migration (unsafe svc_begin_document_deletion)';
  end if;
end $$;

-- ---------- columns ----------
alter table public.source_documents
  add column processing_epoch  integer  not null default 0,
  add column retry_after       timestamptz,
  add column infra_streak      smallint not null default 0
    constraint source_documents_infra_streak_check check (infra_streak between 0 and 100),
  add column lost_worker_count smallint not null default 0
    constraint source_documents_lost_worker_count_check check (lost_worker_count between 0 and 2);
alter table public.document_extracts add column saved_attempt uuid;

-- Same trigger as 0800 (before update, every row), now also counting claims of every version.
create or replace function public.clear_processing_attempt()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.processing_status <> 'processing' then
    new.processing_attempt := null;
  elsif old.processing_status <> 'processing' then
    new.processing_epoch := old.processing_epoch + 1;
  end if;
  return new;
end $$;
revoke all on function public.clear_processing_attempt() from public, anon, authenticated;

-- Backfill: presentations whose deletion began before this migration.
update public.source_documents d
   set processing_status = 'deleting'
  from public.presentations p
 where p.id = d.presentation_id and p.deleting_at is not null and d.processing_status <> 'deleting';

-- ---------- presentation deletion and cleanup: presentation first, then document(s) ----------
create or replace function public.svc_begin_presentation_deletion(p_user_id uuid, p_presentation_id uuid)
returns table (out_bucket text, out_path text)
language plpgsql security invoker set search_path = '' set lock_timeout = '5s' as $$
begin
  perform 1 from public.presentations
   where id = p_presentation_id and user_id = p_user_id for update;
  if not found then
    raise exception 'presentation not found' using errcode = 'P0002';
  end if;
  update public.presentations set deleting_at = coalesce(deleting_at, now())
   where id = p_presentation_id and user_id = p_user_id;
  -- deterministic order; waits for a claim/save/return that is committing right now
  perform 1 from public.source_documents
   where presentation_id = p_presentation_id and user_id = p_user_id order by id for update;
  update public.source_documents set processing_status = 'deleting'
   where presentation_id = p_presentation_id and user_id = p_user_id and processing_status <> 'deleting';
  return query
    select 'source-materials'::text, d.storage_path from public.source_documents d
     where d.presentation_id = p_presentation_id and d.user_id = p_user_id
    union all
    select 'presentation-exports'::text, e.storage_path from public.presentation_exports e
     where e.presentation_id = p_presentation_id and e.user_id = p_user_id;
end $$;

create or replace function public.svc_finish_presentation_deletion(p_user_id uuid, p_presentation_id uuid)
returns boolean language plpgsql security invoker set search_path = '' set lock_timeout = '5s' as $$
begin
  perform 1 from public.presentations
   where id = p_presentation_id and user_id = p_user_id for update;
  if public.svc_objects_remaining(p_user_id, p_presentation_id) then
    raise exception 'storage objects remain for this presentation' using errcode = '55000';
  end if;
  delete from public.presentations
   where id = p_presentation_id and user_id = p_user_id and deleting_at is not null;
  return found;
end $$;

create or replace function public.svc_begin_document_cleanup(p_user_id uuid, p_document_id uuid, p_expected_status text)
returns text language plpgsql security invoker set search_path = '' set lock_timeout = '5s' as $$
declare v_presentation uuid; v_path text; v_status text; v_pres_status text; v_deleting timestamptz;
begin
  if p_user_id is null or p_document_id is null or p_expected_status is null
     or p_expected_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'invalid expected state' using errcode = '22023';
  end if;
  select presentation_id into v_presentation from public.source_documents
   where id = p_document_id and user_id = p_user_id;              -- no lock; never changes
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  select status, deleting_at into v_pres_status, v_deleting from public.presentations
   where id = v_presentation and user_id = p_user_id for update;  -- 1. presentation
  select storage_path, processing_status into v_path, v_status from public.source_documents
   where id = p_document_id and user_id = p_user_id for update;   -- 2. document
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  if v_status <> p_expected_status then
    raise exception 'document state changed' using errcode = '55000';
  end if;
  if v_pres_status not in ('draft', 'failed') and v_deleting is null
     and v_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'document is locked by generation' using errcode = '55000';
  end if;
  if v_status <> 'deleting' then
    update public.source_documents set processing_status = 'deleting' where id = p_document_id;
  end if;
  return v_path;
end $$;

-- Legacy two-argument form (old maintenance): same order, same three cleanup states as 0800.
create or replace function public.svc_begin_document_deletion(p_user_id uuid, p_document_id uuid)
returns text language plpgsql security invoker set search_path = '' set lock_timeout = '5s' as $$
declare v_presentation uuid; v_path text; v_status text;
begin
  select presentation_id into v_presentation from public.source_documents
   where id = p_document_id and user_id = p_user_id;
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  perform 1 from public.presentations
   where id = v_presentation and user_id = p_user_id for update;
  select storage_path, processing_status into v_path, v_status from public.source_documents
   where id = p_document_id and user_id = p_user_id for update;
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  if v_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'document is not in a cleanup state' using errcode = '55000';
  end if;
  update public.source_documents set processing_status = 'deleting' where id = p_document_id;
  return v_path;
end $$;

-- ---------- older claim functions: signatures unchanged, cooldown enforced ----------
create or replace function public.svc_start_document_processing(p_user_id uuid, p_document_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.source_documents set processing_status = 'processing', processing_error = null
   where id = p_document_id and user_id = p_user_id and processing_status = 'uploaded'
     and (retry_after is null or retry_after <= clock_timestamp());
  if not found then
    raise exception 'document is not ready for processing' using errcode = '55000';
  end if;
end $$;

create or replace function public.svc_claim_document_processing(p_user_id uuid, p_document_id uuid)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare v_attempt uuid := pg_catalog.gen_random_uuid();
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'user and document are required' using errcode = '22023';
  end if;
  update public.source_documents
     set processing_status = 'processing', processing_error = null, processing_attempt = v_attempt
   where id = p_document_id and user_id = p_user_id and processing_status = 'uploaded'
     and (retry_after is null or retry_after <= clock_timestamp());
  if not found then
    raise exception 'document is not ready for processing' using errcode = '55000';
  end if;
  return v_attempt;
end $$;

-- ---------- new claim / save / return ----------

-- Claim with the app's own token. 'claimed' | 'already_claimed' (same token: the first reply was
-- lost) | 'cooldown' (retry_after_seconds) | 'stale' (epoch, owner or status differs).
create function public.svc_claim_document_attempt(
  p_user_id uuid, p_document_id uuid, p_attempt uuid, p_expected_epoch integer)
returns table (outcome text, retry_after_seconds integer)
language plpgsql security invoker set search_path = '' set lock_timeout = '2s' as $$
declare v_status text; v_attempt uuid; v_epoch integer; v_retry timestamptz;
begin
  if p_user_id is null or p_document_id is null or p_attempt is null or p_expected_epoch is null then
    raise exception 'user, document, attempt and epoch are required' using errcode = '22023';
  end if;
  select d.processing_status, d.processing_attempt, d.processing_epoch, d.retry_after
    into v_status, v_attempt, v_epoch, v_retry
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id for update;
  if v_status = 'processing' and v_attempt = p_attempt and v_epoch = p_expected_epoch + 1 then
    return query select 'already_claimed'::text, null::integer;
  elsif v_status is distinct from 'uploaded' or v_epoch <> p_expected_epoch then
    return query select 'stale'::text, null::integer;
  elsif v_retry > clock_timestamp() then
    return query select 'cooldown'::text, ceil(extract(epoch from v_retry - clock_timestamp()))::integer;
  else
    update public.source_documents
       set processing_status = 'processing', processing_error = null, processing_attempt = p_attempt
     where id = p_document_id;
    return query select 'claimed'::text, null::integer;
  end if;
end $$;

-- Save the attempt's result. 'saved' | 'already_saved' (this attempt's save already committed) |
-- 'not_current'. Plain insert: an existing extract is never replaced.
create function public.svc_save_document_attempt(
  p_user_id uuid, p_document_id uuid, p_attempt uuid, p_text text, p_page_count integer,
  p_is_truncated boolean, p_extractor_version text)
returns text language plpgsql security invoker set search_path = '' set lock_timeout = '2s' as $$
declare v_status text; v_attempt uuid;
begin
  if p_user_id is null or p_document_id is null or p_attempt is null then
    raise exception 'user, document and attempt are required' using errcode = '22023';
  end if;
  select d.processing_status, d.processing_attempt into v_status, v_attempt
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id for update;
  if v_status = 'ready' and exists (
       select 1 from public.document_extracts e
        where e.source_document_id = p_document_id and e.saved_attempt = p_attempt) then
    return 'already_saved';
  end if;
  if v_status is distinct from 'processing' or v_attempt is distinct from p_attempt then
    return 'not_current';
  end if;
  insert into public.document_extracts
    (source_document_id, user_id, extracted_text, page_count, is_truncated, extractor_version, saved_attempt)
  values (p_document_id, p_user_id, p_text, p_page_count, p_is_truncated, p_extractor_version, p_attempt);
  update public.source_documents set processing_status = 'ready' where id = p_document_id;
  return 'saved';
end $$;

-- Hand the attempt back (processing -> uploaded) behind a cooldown; never a permanent failure.
--   p_cause 'infrastructure': 15, 30, 60, 120, 240, then 300 s (streak restarts one hour after the
--     last cooldown ended). 'worker_lost': 15 s, 30 s, then 6 hours for the third and later.
--   'returned'    our attempt went back to `uploaded`
--   'cancelled'   the claim had not landed: the epoch moves on, so it never can
--   'not_current' anything else (saved, deleting, newer attempt, already returned)
-- A cooldown is never shortened, and neither cause touches memory_release_count.
create function public.svc_return_document_attempt(
  p_user_id uuid, p_document_id uuid, p_attempt uuid, p_expected_epoch integer, p_cause text)
returns table (outcome text, retry_after_seconds integer)
language plpgsql security invoker set search_path = '' set lock_timeout = '2s' as $$
declare
  v_status text; v_attempt uuid; v_epoch integer; v_retry timestamptz; v_streak integer; v_lost integer;
  v_delay integer; v_until timestamptz; v_outcome text;
begin
  if p_user_id is null or p_document_id is null or p_attempt is null or p_expected_epoch is null
     or p_cause is null or p_cause not in ('infrastructure', 'worker_lost') then
    raise exception 'missing or invalid argument' using errcode = '22023';
  end if;
  select d.processing_status, d.processing_attempt, d.processing_epoch, d.retry_after, d.infra_streak, d.lost_worker_count
    into v_status, v_attempt, v_epoch, v_retry, v_streak, v_lost
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id for update;
  if v_status = 'processing' and v_attempt = p_attempt and v_epoch = p_expected_epoch + 1 then
    v_outcome := 'returned';
  elsif v_status = 'uploaded' and v_epoch = p_expected_epoch then
    v_outcome := 'cancelled';
  else
    return query select 'not_current'::text, null::integer;
    return;
  end if;

  if p_cause = 'worker_lost' then
    v_delay := case when v_lost >= 2 then 21600 when v_lost = 1 then 30 else 15 end;
    v_lost := least(v_lost + 1, 2);
  else
    v_streak := case when v_retry is null or v_retry < clock_timestamp() - interval '1 hour' then 1 else least(v_streak + 1, 100) end;
    v_delay := (array[15, 30, 60, 120, 240, 300])[least(v_streak, 6)];
  end if;
  v_until := greatest(coalesce(v_retry, '-infinity'::timestamptz), clock_timestamp() + make_interval(secs => v_delay));

  update public.source_documents
     set processing_status = 'uploaded', processing_error = null,
         processing_epoch = case when v_outcome = 'cancelled' then v_epoch + 1 else v_epoch end,
         infra_streak = v_streak, lost_worker_count = v_lost, retry_after = v_until
   where id = p_document_id;
  return query select v_outcome, ceil(extract(epoch from v_until - clock_timestamp()))::integer;
end $$;

-- ---------- 0800 functions with new behaviour, same signatures ----------

-- Memory release: first and second as in 0800. The third and later keep the document `uploaded`
-- behind a 6 hour cooldown (was: failed SERVER_CAPACITY). Still returns 'cap_reached', so 0800 app
-- instances re-read the row and report a retryable error.
create or replace function public.svc_release_document_processing(p_user_id uuid, p_document_id uuid, p_attempt uuid)
returns text language plpgsql security invoker set search_path = '' set lock_timeout = '2s' as $$
declare v_count smallint; v_retry timestamptz;
begin
  if p_user_id is null or p_document_id is null or p_attempt is null then
    raise exception 'user, document and attempt are required' using errcode = '22023';
  end if;
  select d.memory_release_count, d.retry_after into v_count, v_retry
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id
     and d.processing_status = 'processing' and d.processing_attempt = p_attempt
     for update;
  if not found then
    return 'not_current';
  end if;
  if v_count >= 2 then
    update public.source_documents
       set processing_status = 'uploaded', processing_error = null,
           retry_after = greatest(coalesce(v_retry, '-infinity'::timestamptz), clock_timestamp() + interval '6 hours')
     where id = p_document_id;
    return 'cap_reached';
  end if;
  update public.source_documents
     set processing_status = 'uploaded', processing_error = null, memory_release_count = v_count + 1
   where id = p_document_id;
  return 'released';
end $$;

-- Abandoned attempt (observed token, 2 minutes without change by the database clock). A token
-- attempt goes back to `uploaded` as a lost worker: first and second at once, third and later
-- behind 6 hours. A token-less legacy attempt still fails: it must stay a document's last attempt.
create or replace function public.svc_recover_abandoned_processing(
  p_user_id uuid, p_document_id uuid, p_observed_attempt uuid, p_error text)
returns boolean language plpgsql security invoker set search_path = '' set lock_timeout = '2s' as $$
declare v_lost smallint; v_retry timestamptz;
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'user and document are required' using errcode = '22023';
  end if;
  select d.lost_worker_count, d.retry_after into v_lost, v_retry
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id
     and d.processing_status = 'processing'
     and d.processing_attempt is not distinct from p_observed_attempt
     and d.updated_at < now() - interval '2 minutes'
     for update;
  if not found then
    return false;
  end if;
  if p_observed_attempt is null then
    update public.source_documents
       set processing_status = 'failed', processing_error = left(p_error, 500)
     where id = p_document_id;
  else
    update public.source_documents
       set processing_status = 'uploaded', processing_error = null,
           lost_worker_count = least(v_lost + 1, 2),
           retry_after = case when v_lost >= 2
             then greatest(coalesce(v_retry, '-infinity'::timestamptz), clock_timestamp() + interval '6 hours')
             else v_retry end
     where id = p_document_id;
  end if;
  return true;
end $$;

-- ---------- execute privileges: explicit for every function this file creates or replaces ----------
do $$
declare f regprocedure;
begin
  foreach f in array array[
    'public.svc_begin_presentation_deletion(uuid,uuid)',
    'public.svc_finish_presentation_deletion(uuid,uuid)',
    'public.svc_begin_document_cleanup(uuid,uuid,text)',
    'public.svc_begin_document_deletion(uuid,uuid)',
    'public.svc_start_document_processing(uuid,uuid)',
    'public.svc_claim_document_processing(uuid,uuid)',
    'public.svc_claim_document_attempt(uuid,uuid,uuid,integer)',
    'public.svc_save_document_attempt(uuid,uuid,uuid,text,integer,boolean,text)',
    'public.svc_return_document_attempt(uuid,uuid,uuid,integer,text)',
    'public.svc_release_document_processing(uuid,uuid,uuid)',
    'public.svc_recover_abandoned_processing(uuid,uuid,uuid,text)'
  ]::regprocedure[] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
