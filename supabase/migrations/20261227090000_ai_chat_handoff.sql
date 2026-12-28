-- AI chat handoff for CDM Food: lets a person in "Ask AI" ask for a human, and lets CDM Partners see
-- and answer that conversation. Nothing is kept for an ordinary Ask AI conversation -- a row here only
-- exists once a session has asked for a human. Sessions are live-only: no history keeps once a session
-- goes stale (expires_at) or is closed. Partners reads/replies through cdm-control, never directly
-- against these tables.
--
-- CDM Food has no organizations table (each person is their own account), so this is keyed by user_id
-- alone, the same as CDM Studio's version of this feature.

CREATE TABLE public.chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'needs_human' CHECK (status IN ('needs_human', 'human_active', 'closed')),
  reason text CHECK (reason IS NULL OR length(reason) <= 200),
  page text CHECK (page IS NULL OR length(page) <= 200),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);
CREATE INDEX chat_sessions_status_idx ON public.chat_sessions (status, last_activity_at DESC);
CREATE INDEX chat_sessions_user_idx ON public.chat_sessions (user_id, started_at DESC);

CREATE TABLE public.chat_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES public.chat_sessions (id) ON DELETE CASCADE,
  sender text NOT NULL CHECK (sender IN ('ai', 'customer', 'human')),
  body text NOT NULL CHECK (length(body) <= 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_session_idx ON public.chat_messages (session_id, id);

ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
-- No policies: only the service role (food-ai, cdm-control) touches these. The person's browser
-- goes through food-ai; CDM Partners goes through cdm-control.
REVOKE ALL ON public.chat_sessions, public.chat_messages FROM public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.chat_start_session(p_user uuid, p_page text, p_reason text, p_history jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_msg jsonb;
BEGIN
  INSERT INTO chat_sessions (user_id, page, reason)
  VALUES (p_user, left(nullif(p_page, ''), 200), left(nullif(p_reason, ''), 200))
  RETURNING id INTO v_id;

  FOR v_msg IN SELECT * FROM jsonb_array_elements(coalesce(p_history, '[]'::jsonb)) LOOP
    INSERT INTO chat_messages (session_id, sender, body)
    VALUES (
      v_id,
      CASE WHEN (v_msg ->> 'role') = 'assistant' THEN 'ai' ELSE 'customer' END,
      left(coalesce(v_msg ->> 'content', ''), 4000)
    );
  END LOOP;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.chat_add_message(p_session uuid, p_sender text, p_body text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
  v_expires timestamptz;
BEGIN
  IF p_sender NOT IN ('customer', 'human') THEN
    RAISE EXCEPTION 'Unknown sender';
  END IF;

  SELECT status, expires_at INTO v_status, v_expires FROM chat_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session not found';
  END IF;

  IF v_status = 'closed' OR v_expires < now() THEN
    UPDATE chat_sessions SET status = 'closed' WHERE id = p_session AND status <> 'closed';
    RAISE EXCEPTION 'This chat has ended. Please start a new one.';
  END IF;

  INSERT INTO chat_messages (session_id, sender, body) VALUES (p_session, p_sender, left(p_body, 4000));

  UPDATE chat_sessions
     SET last_activity_at = now(),
         expires_at = now() + interval '30 minutes',
         status = CASE WHEN p_sender = 'human' THEN 'human_active' ELSE status END
   WHERE id = p_session;
END;
$$;

CREATE OR REPLACE FUNCTION public.chat_poll(p_user uuid, p_session uuid, p_after_id bigint DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_status text;
  v_expires timestamptz;
BEGIN
  SELECT user_id, status, expires_at INTO v_owner, v_status, v_expires
    FROM chat_sessions WHERE id = p_session;

  IF NOT FOUND OR v_owner <> p_user THEN
    RAISE EXCEPTION 'Session not found';
  END IF;

  IF v_status <> 'closed' AND v_expires < now() THEN
    UPDATE chat_sessions SET status = 'closed' WHERE id = p_session;
    v_status := 'closed';
  END IF;

  RETURN jsonb_build_object(
    'status', v_status,
    'expires_at', v_expires,
    'messages', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', m.id, 'sender', m.sender, 'body', m.body, 'created_at', m.created_at) ORDER BY m.id)
        FROM chat_messages m WHERE m.session_id = p_session AND m.id > p_after_id
    ), '[]'::jsonb)
  );
END;
$$;

-- Partners-side list and thread. User's email is enriched in TypeScript by cdm-control's
-- chat_handoffs action (auth.admin.getUserById), the same way CDM Studio's does it -- these
-- functions only have profiles to join.
CREATE OR REPLACE FUNCTION public.cdm_control_chat_handoffs(p_status text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.last_activity_at DESC), '[]'::jsonb) FROM (
    SELECT s.id, s.user_id, p.display_name AS user_name, s.status, s.reason, s.page, s.started_at, s.last_activity_at, s.expires_at
      FROM chat_sessions s
      JOIN profiles p ON p.id = s.user_id
     WHERE p_status IS NULL OR p_status = '' OR s.status = p_status
     ORDER BY s.last_activity_at DESC
     LIMIT 300
  ) x;
$$;

CREATE OR REPLACE FUNCTION public.cdm_control_chat_thread(p_session uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'session', (
      SELECT to_jsonb(s) FROM (
        SELECT s.id, s.user_id, p.display_name AS user_name, s.status, s.reason, s.page, s.started_at, s.last_activity_at, s.expires_at
          FROM chat_sessions s
          JOIN profiles p ON p.id = s.user_id
         WHERE s.id = p_session
      ) s
    ),
    'messages', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', m.id, 'sender', m.sender, 'body', m.body, 'created_at', m.created_at) ORDER BY m.id)
        FROM chat_messages m WHERE m.session_id = p_session
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.cdm_control_chat_reply(p_session uuid, p_body text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM chat_add_message(p_session, 'human', p_body);
  RETURN jsonb_build_object('id', p_session, 'status', 'human_active');
END;
$$;

REVOKE ALL ON FUNCTION public.chat_start_session(uuid, text, text, jsonb) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.chat_add_message(uuid, text, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.chat_poll(uuid, uuid, bigint) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.cdm_control_chat_handoffs(text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.cdm_control_chat_thread(uuid) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.cdm_control_chat_reply(uuid, text) FROM public, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.chat_start_session(uuid, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.chat_add_message(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.chat_poll(uuid, uuid, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.cdm_control_chat_handoffs(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cdm_control_chat_thread(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.cdm_control_chat_reply(uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';
