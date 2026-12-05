-- TeachMate AI - 8: retryable document processing (attempt tokens + bounded memory-pressure releases)
-- Design: TASK 005.7.4 / 005.7.6.1, approved in TASK 005.7.6 / 005.7.6.2. Do not edit after it is
-- applied; fix forward.
--
-- Attempts
--   * Legacy attempts (old app instances: svc_start_document_processing) have NO token.
--   * New attempts (svc_claim_document_processing) always get a fresh random token.
--   * Legacy save/fail act ONLY on token-less attempts, regardless of elapsed time.
--   * Token-scoped save/fail/release require the exact current token.
--   * Abandoned attempts are recovered by compare-and-swap on the OBSERVED token (null = legacy).
--
-- Why a stale call can never change a newer attempt: the only ways into `uploaded` are
-- verification (from pending_upload, one-way) and release (from a TOKEN attempt). So a token-less
-- attempt can never be followed by another attempt, and every attempt that follows a release has
-- a fresh token that no earlier caller can know.
--
-- Releases: a worker terminated under SHARED memory pressure hands the document back to `uploaded`
-- at most twice; the third time it fails permanently with SERVER_CAPACITY.
--
-- Quotas: no function here changes file_size or the usage ledger; `uploaded` and `processing` both
-- count as stored bytes, so a release changes no quota.

do $$
begin
  if current_user <> 'postgres' then
    raise exception 'migrations must run as postgres (current_user = %)', current_user;
  end if;
end $$;

-- ---------- columns and invariants ----------
alter table public.source_documents
  add column processing_attempt uuid,
  add column memory_release_count smallint not null default 0;

alter table public.source_documents
  add constraint source_documents_memory_release_count_check
    check (memory_release_count between 0 and 2),
  add constraint source_documents_attempt_only_while_processing
    check (processing_attempt is null or processing_status = 'processing');

-- Any transition out of `processing` (ready, failed, uploaded, deleting; through new or legacy
-- functions) clears the token, so the invariant above always holds and a token is never reused.
create function public.clear_processing_attempt()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.processing_status <> 'processing' then
    new.processing_attempt := null;
  end if;
  return new;
end $$;
revoke all on function public.clear_processing_attempt() from public, anon, authenticated;

create trigger source_documents_clear_attempt before update on public.source_documents
  for each row execute function public.clear_processing_attempt();

-- ---------- legacy functions (old app instances): same signatures, token-less attempts only ----------
-- svc_start_document_processing is unchanged: it creates a token-less attempt.

-- Legacy save: only a token-less attempt.
create or replace function public.svc_save_document_extract(
  p_user_id uuid, p_document_id uuid, p_text text, p_page_count integer,
  p_is_truncated boolean, p_extractor_version text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.source_documents
   where id = p_document_id and user_id = p_user_id and processing_status = 'processing'
     and processing_attempt is null
     for update;
  if not found then
    raise exception 'document is not processing' using errcode = '55000';
  end if;
  insert into public.document_extracts
    (source_document_id, user_id, extracted_text, page_count, is_truncated, extractor_version)
  values (p_document_id, p_user_id, p_text, p_page_count, p_is_truncated, p_extractor_version)
  on conflict (source_document_id) do update
    set extracted_text = excluded.extracted_text, page_count = excluded.page_count,
        is_truncated = excluded.is_truncated, extractor_version = excluded.extractor_version,
        created_at = now();
  update public.source_documents set processing_status = 'ready' where id = p_document_id;
end $$;

-- Legacy fail: only `pending_upload` (one-way: once verified it never returns, so a delayed call
-- cannot reach a verified document) and token-less `processing`. `uploaded` is NOT accepted any
-- more: an old instance's delayed failure must not reach a document verified or released since;
-- old code then re-reads and answers a retryable error, and new code handles the document.
create or replace function public.svc_fail_document(p_user_id uuid, p_document_id uuid, p_error text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.source_documents
     set processing_status = 'failed', processing_error = left(p_error, 500)
   where id = p_document_id and user_id = p_user_id
     and (processing_status = 'pending_upload'
          or (processing_status = 'processing' and processing_attempt is null));
end $$;

-- Legacy deletion start (old maintenance): only the cleanup states it ever selects. A live
-- `uploaded` / `processing` / `ready` document can no longer be moved to `deleting` by a stale
-- candidate. New code uses svc_begin_document_cleanup (expected-state check).
create or replace function public.svc_begin_document_deletion(p_user_id uuid, p_document_id uuid)
returns text language plpgsql security invoker set search_path = '' as $$
declare v_path text; v_doc_status text; v_pres_status text; v_deleting timestamptz;
begin
  select d.storage_path, d.processing_status, p.status, p.deleting_at
    into v_path, v_doc_status, v_pres_status, v_deleting
    from public.source_documents d
    join public.presentations p on p.id = d.presentation_id
   where d.id = p_document_id and d.user_id = p_user_id
     for update of d, p;
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  if v_doc_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'document is not in a cleanup state' using errcode = '55000';
  end if;
  if v_pres_status not in ('draft', 'failed') and v_deleting is null
     and v_doc_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'document is locked by generation' using errcode = '55000';
  end if;
  update public.source_documents set processing_status = 'deleting' where id = p_document_id;
  return v_path;
end $$;

-- ---------- token-scoped functions (new app) ----------

-- Claim (uploaded -> processing) with a fresh token. Raises 55000 when not claimable.
create function public.svc_claim_document_processing(p_user_id uuid, p_document_id uuid)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare v_attempt uuid := pg_catalog.gen_random_uuid();
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'user and document are required' using errcode = '22023';
  end if;
  update public.source_documents
     set processing_status = 'processing', processing_error = null, processing_attempt = v_attempt
   where id = p_document_id and user_id = p_user_id and processing_status = 'uploaded';
  if not found then
    raise exception 'document is not ready for processing' using errcode = '55000';
  end if;
  return v_attempt;
end $$;

-- Release after shared memory pressure. Returns
--   'released'    processing -> uploaded, memory_release_count + 1 (at most 2 times);
--   'cap_reached' processing -> failed (SERVER_CAPACITY), count unchanged;
--   'not_current' nothing changed: other owner, other state, newer attempt, or already released.
-- The row lock serialises concurrent calls; READ COMMITTED re-checks the WHERE clause on the
-- updated row, so a second call with the same token sees `uploaded` and returns 'not_current'.
create function public.svc_release_document_processing(p_user_id uuid, p_document_id uuid, p_attempt uuid)
returns text language plpgsql security invoker set search_path = '' as $$
declare v_count smallint;
begin
  if p_user_id is null or p_document_id is null or p_attempt is null then
    raise exception 'user, document and attempt are required' using errcode = '22023';
  end if;
  select d.memory_release_count into v_count
    from public.source_documents d
   where d.id = p_document_id and d.user_id = p_user_id
     and d.processing_status = 'processing' and d.processing_attempt = p_attempt
     for update;
  if not found then
    return 'not_current';
  end if;
  if v_count >= 2 then
    update public.source_documents
       set processing_status = 'failed', processing_error = 'SERVER_CAPACITY'
     where id = p_document_id;
    return 'cap_reached';
  end if;
  update public.source_documents
     set processing_status = 'uploaded', processing_error = null, memory_release_count = v_count + 1
   where id = p_document_id;
  return 'released';
end $$;

-- Fail the caller's own attempt. Returns true when this call recorded the failure.
create function public.svc_fail_document_attempt(p_user_id uuid, p_document_id uuid, p_attempt uuid, p_error text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_document_id is null or p_attempt is null then
    raise exception 'user, document and attempt are required' using errcode = '22023';
  end if;
  update public.source_documents
     set processing_status = 'failed', processing_error = left(p_error, 500)
   where id = p_document_id and user_id = p_user_id
     and processing_status = 'processing' and processing_attempt = p_attempt;
  return found;
end $$;

-- Save the caller's own attempt (processing -> ready). Raises 55000 when the attempt is not current.
create function public.svc_save_document_extract_attempt(
  p_user_id uuid, p_document_id uuid, p_attempt uuid, p_text text, p_page_count integer,
  p_is_truncated boolean, p_extractor_version text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_document_id is null or p_attempt is null then
    raise exception 'user, document and attempt are required' using errcode = '22023';
  end if;
  perform 1 from public.source_documents
   where id = p_document_id and user_id = p_user_id
     and processing_status = 'processing' and processing_attempt = p_attempt
     for update;
  if not found then
    raise exception 'document attempt is not current' using errcode = '55000';
  end if;
  insert into public.document_extracts
    (source_document_id, user_id, extracted_text, page_count, is_truncated, extractor_version)
  values (p_document_id, p_user_id, p_text, p_page_count, p_is_truncated, p_extractor_version)
  on conflict (source_document_id) do update
    set extracted_text = excluded.extracted_text, page_count = excluded.page_count,
        is_truncated = excluded.is_truncated, extractor_version = excluded.extractor_version,
        created_at = now();
  update public.source_documents set processing_status = 'ready' where id = p_document_id;
end $$;

-- Fail a document BEFORE any claim, only in the exact state the caller observed (status and
-- release count). A delayed call cannot land after verification, a claim or a release.
create function public.svc_fail_unclaimed_document(
  p_user_id uuid, p_document_id uuid, p_expected_status text, p_expected_release_count smallint, p_error text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_document_id is null or p_expected_release_count is null
     or p_expected_status is null or p_expected_status not in ('pending_upload', 'uploaded') then
    raise exception 'invalid expected state' using errcode = '22023';
  end if;
  update public.source_documents
     set processing_status = 'failed', processing_error = left(p_error, 500)
   where id = p_document_id and user_id = p_user_id
     and processing_status = p_expected_status
     and memory_release_count = p_expected_release_count;
  return found;
end $$;

-- Recover an ABANDONED attempt: only the attempt the caller observed (token, or null for a legacy
-- attempt) and only after 2 minutes without change by the database clock. The token comparison is
-- what guarantees no newer attempt is touched; the age only avoids failing the observed attempt
-- while it may still be running.
create function public.svc_recover_abandoned_processing(
  p_user_id uuid, p_document_id uuid, p_observed_attempt uuid, p_error text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_user_id is null or p_document_id is null then
    raise exception 'user and document are required' using errcode = '22023';
  end if;
  update public.source_documents
     set processing_status = 'failed', processing_error = left(p_error, 500)
   where id = p_document_id and user_id = p_user_id
     and processing_status = 'processing'
     and processing_attempt is not distinct from p_observed_attempt
     and updated_at < now() - interval '2 minutes';
  return found;
end $$;

-- Start a cleanup deletion (-> deleting) only if the document is still in the state the caller
-- observed: pending_upload (abandoned upload), failed (retention) or deleting (resume). Returns the
-- storage path. P0002: gone; 55000: state changed / locked; 22023: invalid expected state.
create function public.svc_begin_document_cleanup(p_user_id uuid, p_document_id uuid, p_expected_status text)
returns text language plpgsql security invoker set search_path = '' as $$
declare v_path text; v_doc_status text; v_pres_status text; v_deleting timestamptz;
begin
  if p_user_id is null or p_document_id is null or p_expected_status is null
     or p_expected_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'invalid expected state' using errcode = '22023';
  end if;
  select d.storage_path, d.processing_status, p.status, p.deleting_at
    into v_path, v_doc_status, v_pres_status, v_deleting
    from public.source_documents d
    join public.presentations p on p.id = d.presentation_id
   where d.id = p_document_id and d.user_id = p_user_id
     for update of d, p;
  if not found then
    raise exception 'document not found' using errcode = 'P0002';
  end if;
  if v_doc_status <> p_expected_status then
    raise exception 'document state changed' using errcode = '55000';
  end if;
  if v_pres_status not in ('draft', 'failed') and v_deleting is null
     and v_doc_status not in ('pending_upload', 'failed', 'deleting') then
    raise exception 'document is locked by generation' using errcode = '55000';
  end if;
  if v_doc_status <> 'deleting' then
    update public.source_documents set processing_status = 'deleting' where id = p_document_id;
  end if;
  return v_path;
end $$;

-- ---------- execute privileges: explicit for every function this file creates or replaces ----------
-- (create or replace keeps existing grants; they are restated so this file stands on its own.)
revoke all on function public.svc_save_document_extract(uuid, uuid, text, integer, boolean, text)          from public, anon, authenticated;
revoke all on function public.svc_fail_document(uuid, uuid, text)                                          from public, anon, authenticated;
revoke all on function public.svc_begin_document_deletion(uuid, uuid)                                      from public, anon, authenticated;
revoke all on function public.svc_claim_document_processing(uuid, uuid)                                    from public, anon, authenticated;
revoke all on function public.svc_release_document_processing(uuid, uuid, uuid)                            from public, anon, authenticated;
revoke all on function public.svc_fail_document_attempt(uuid, uuid, uuid, text)                            from public, anon, authenticated;
revoke all on function public.svc_save_document_extract_attempt(uuid, uuid, uuid, text, integer, boolean, text) from public, anon, authenticated;
revoke all on function public.svc_fail_unclaimed_document(uuid, uuid, text, smallint, text)                from public, anon, authenticated;
revoke all on function public.svc_recover_abandoned_processing(uuid, uuid, uuid, text)                     from public, anon, authenticated;
revoke all on function public.svc_begin_document_cleanup(uuid, uuid, text)                                 from public, anon, authenticated;

grant execute on function public.svc_save_document_extract(uuid, uuid, text, integer, boolean, text)          to service_role;
grant execute on function public.svc_fail_document(uuid, uuid, text)                                          to service_role;
grant execute on function public.svc_begin_document_deletion(uuid, uuid)                                      to service_role;
grant execute on function public.svc_claim_document_processing(uuid, uuid)                                    to service_role;
grant execute on function public.svc_release_document_processing(uuid, uuid, uuid)                            to service_role;
grant execute on function public.svc_fail_document_attempt(uuid, uuid, uuid, text)                            to service_role;
grant execute on function public.svc_save_document_extract_attempt(uuid, uuid, uuid, text, integer, boolean, text) to service_role;
grant execute on function public.svc_fail_unclaimed_document(uuid, uuid, text, smallint, text)                to service_role;
grant execute on function public.svc_recover_abandoned_processing(uuid, uuid, uuid, text)                     to service_role;
grant execute on function public.svc_begin_document_cleanup(uuid, uuid, text)                                 to service_role;
