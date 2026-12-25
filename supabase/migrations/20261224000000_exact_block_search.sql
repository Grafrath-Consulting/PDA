-- Make semantic search complete.
--
-- block_chunks_embedding_idx was built with 100 ivfflat lists on an empty
-- table, so its list centers do not describe the data, and a query reads one
-- list (ivfflat.probes defaults to 1). Most matches are never looked at.
--
-- Every search is for one user, and one user has few enough chunks to compare
-- all of them. Without the vector index the planner does that. Revisit this if
-- one user's scan becomes slow; an approximate index would then need to be
-- measured against these exact results.
--
-- match_blocks replaces match_chunks in the app. It applies the workspace,
-- scratchpad, and deleted filters before the limit instead of after it, and
-- returns one row per block, so neither filtering nor one long block can leave
-- a search short. match_chunks stays, so the app keeps working if this runs
-- before the new code is deployed. Apply this first, then deploy.
--
-- To undo: redeploy the old code, drop match_blocks, and recreate the index
-- from 20260318000000_block_chunks_embeddings.sql.

drop index if exists public.block_chunks_embedding_idx;

create index if not exists block_chunks_user_id_idx
  on public.block_chunks (user_id);

analyze public.block_chunks;

create or replace function public.match_blocks(
  query_embedding    vector(512),
  match_user_id      uuid,
  match_threshold    float default 0.28,
  match_count        int default 20,
  match_workspace_id uuid default null
)
returns table (
  block_id   uuid,
  chunk_text text,
  similarity float
)
language sql
stable
set search_path = public
as $$
  select best.block_id, best.chunk_text, best.similarity
  from (
    select distinct on (bc.block_id)
      bc.block_id,
      bc.chunk_text,
      1 - (bc.embedding <=> query_embedding) as similarity
    from block_chunks bc
    join journal_blocks jb on jb.id = bc.block_id
    where bc.user_id = match_user_id
      and jb.user_id = match_user_id
      and bc.embedding is not null
      and jb.deleted_at is null
      and not jb.is_scratch
      and (match_workspace_id is null or jb.workspace_id = match_workspace_id)
    order by bc.block_id, bc.embedding <=> query_embedding, bc.chunk_index
  ) best
  where best.similarity > match_threshold
  order by best.similarity desc, best.block_id
  limit match_count;
$$;

-- Only the server calls this, with the service role and a verified user id.
revoke execute on function public.match_blocks(vector, uuid, float, int, uuid)
  from public, anon, authenticated;
grant execute on function public.match_blocks(vector, uuid, float, int, uuid)
  to service_role;
