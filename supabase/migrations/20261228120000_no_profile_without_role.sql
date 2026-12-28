-- ============================================================
-- An account that names no role and no store gets no access.
--
-- `handle_new_user` used to treat such an account as 'super_admin'. With public
-- sign-up enabled, anyone registering with their own email became the platform
-- administrator.
--
-- It cannot simply reject the account: hosted GoTrue inserts the row first and
-- adds app_metadata in a later UPDATE (see 20260823100000), so every account
-- looks empty for a moment. Instead no profile is created until app_metadata --
-- writable only with the service role key -- names a role or a store.
--
-- Changes no existing data. Safe to re-run.
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  meta_role   TEXT := NULLIF(NEW.raw_app_meta_data ->> 'role', '');
  meta_tenant TEXT := NULLIF(NEW.raw_app_meta_data ->> 'tenant_id', '');
  meta_app    TEXT := NULLIF(NEW.raw_app_meta_data ->> 'app_role', '');
  resolved    TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only the moment a role or store is assigned matters here. Other writes to
    -- app_metadata (provider links, for one) must not bring a profile back.
    IF meta_role IS NOT DISTINCT FROM NULLIF(OLD.raw_app_meta_data ->> 'role', '')
       AND meta_tenant IS NOT DISTINCT FROM NULLIF(OLD.raw_app_meta_data ->> 'tenant_id', '') THEN
      RETURN NEW;
    END IF;
    -- An existing profile is kept in step by sync_app_metadata_to_profile.
    IF EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.id) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF meta_role IS NULL AND meta_tenant IS NULL THEN
    RETURN NEW;
  END IF;

  resolved := COALESCE(meta_role, 'staff');

  IF resolved <> 'super_admin' AND meta_tenant IS NULL THEN
    IF TG_OP = 'UPDATE' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Cannot create %: a tenant user needs app_metadata.tenant_id', NEW.email;
  END IF;

  INSERT INTO public.profiles (id, email, role, tenant_id, app_role, permissions, full_name, phone, avatar_url)
  VALUES (
    NEW.id,
    NEW.email,
    resolved,
    CASE WHEN resolved = 'super_admin' THEN NULL ELSE meta_tenant END,
    public.app_role_for(resolved, meta_app),
    COALESCE(
      ARRAY(SELECT jsonb_array_elements_text(NEW.raw_app_meta_data -> 'permissions')),
      '{}'::TEXT[]
    ),
    NULLIF(NEW.raw_user_meta_data ->> 'full_name', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'phone', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'avatar_url', '')
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_metadata_assigned ON auth.users;
CREATE TRIGGER on_auth_user_metadata_assigned
  AFTER UPDATE OF raw_app_meta_data ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
