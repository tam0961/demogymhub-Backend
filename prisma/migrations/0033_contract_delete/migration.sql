CREATE OR REPLACE FUNCTION contract_events_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.contract_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'contract_events is append-only';
END;
$$ LANGUAGE plpgsql;
