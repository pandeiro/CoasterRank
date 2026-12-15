-- Fix #267: new-coaster submissions broken since 20260912170000.
--
-- The /submit client sends `suggested_fields` with the two optional keys
-- ALWAYS present, riding as explicit JSON nulls when empty:
--
--   SubmitPage:      park_location = park_id ? null : serializeParkLocation(...)
--   serializeManufacturerPicks: { manufacturer_ids, proposed_manufacturers }
--
-- `submission_payload_valid()` tested absence of those two keys with jsonb
-- `->` ("key" is null) instead of `->>` like every other key. In Postgres,
-- `{"k":null}::jsonb -> 'k'` returns a jsonb null SCALAR, which `IS NULL`
-- evaluates as false — so an explicitly-present null key fell through to the
-- "must be a valid array/object" branch and failed the whole CHECK. Every
-- new submission since the 20260912 deploy died with 23514
-- (coaster_submissions_payload_check); client-side validateNewSubmission
-- treats null keys as absent, so users only saw the raw Postgres error.
--
-- Fix: normalize the payload for the VALUE checks with jsonb_strip_nulls, so
-- an explicit null key behaves exactly like an absent one — which is what
-- the 20260912 comments already claimed ("JSON null counts as 'absent'").
-- The SHAPE checks stay on the RAW payload:
--
--   * the kind='new' required-keys `?&` must stay raw, because empty stats
--     ride as JSON nulls too — stripping those keys would break minimal
--     submissions the other way;
--   * the allowlist must stay raw, so an unknown key riding as null
--     ("nickname": null) is still rejected.
--
-- Stripping also defuses a second latent crash from the same client shape:
-- picking only PROPOSED manufacturers sends `"manufacturer_ids": null` next
-- to a non-null `proposed_manufacturers` array, and the combined-cap clause
-- called jsonb_array_length on the jsonb null scalar → 22023.
--
-- Strictly more permissive: every row valid under the old body stays valid,
-- so the existing CHECK (bound by OID — create or replace keeps the OID and
-- the immutable marker) needs no drop/re-add and no re-validation.

create or replace function public.submission_payload_valid(
  p_kind submission_kind,
  p_park_id uuid,
  p_fields jsonb
)
returns boolean
language sql
immutable
set search_path = public
as $$
  with f as (
    -- Value-check view: explicit JSON-null keys (top level and inside the
    -- park_location object) count as ABSENT, matching the ->>-based optional
    -- scalar checks and the client-side validator. Null ARRAY elements are
    -- left in place (jsonb_strip_nulls only strips object fields) and keep
    -- failing the per-entry object check, as before.
    select coalesce(jsonb_strip_nulls(p_fields), '{}'::jsonb) as v
  )
  select coalesce(jsonb_typeof(p_fields) = 'object', false)
    -- key shape per kind (raw payload: required keys may ride as JSON null,
    -- unknown keys must fail even when riding as JSON null)
    and (
      (p_kind = 'new'
        and p_fields ?& array['height_m', 'speed_kmh', 'length_m', 'inversions', 'material']
        and not exists (
          select 1
          from jsonb_object_keys(p_fields) as new_key
          where new_key not in (
            'height_m', 'speed_kmh', 'length_m', 'inversions', 'material',
            'manufacturer_id', 'manufacturer_ids', 'status', 'model', 'type', 'opening_date',
            'proposed_manufacturers', 'park_location'
          )
        ))
      or
      (p_kind = 'edit'
        and not exists (
          select 1
          from jsonb_object_keys(p_fields) as edit_key
          where edit_key not in (
            'height_m', 'speed_kmh', 'length_m', 'inversions', 'material',
            'manufacturer_id', 'manufacturer_ids', 'status', 'model', 'type', 'opening_date', 'name',
            'proposed_manufacturers', 'park_location'
          )
        ))
    )
    -- numeric stats: absent (missing key or JSON null) or a sane magnitude.
    -- Bounds have wide headroom over real records (tallest ~139 m, fastest
    -- ~240 km/h, longest ~2479 m, most inversions 14) to catch fat-fingers
    -- and hostile values without rejecting legitimate outliers.
    and (f.v->>'height_m' is null
      or (f.v->>'height_m' ~ '^[0-9]+(\.[0-9]+)?$'
        and (f.v->>'height_m')::numeric between 0 and 500))
    and (f.v->>'speed_kmh' is null
      or (f.v->>'speed_kmh' ~ '^[0-9]+(\.[0-9]+)?$'
        and (f.v->>'speed_kmh')::numeric between 0 and 500))
    and (f.v->>'length_m' is null
      or (f.v->>'length_m' ~ '^[0-9]+(\.[0-9]+)?$'
        and (f.v->>'length_m')::numeric between 0 and 10000))
    and (f.v->>'inversions' is null
      or (f.v->>'inversions' ~ '^[0-9]+$'
        and (f.v->>'inversions')::numeric between 0 and 30))
    and (f.v->>'material' is null
      or f.v->>'material' in ('steel', 'wood', 'hybrid', 'other'))
    -- legacy single manufacturer (uuid) — kept so older pending submissions
    -- and older clients stay valid.
    and (f.v->>'manufacturer_id' is null
      or (jsonb_typeof(f.v->'manufacturer_id') = 'string'
        and f.v->>'manufacturer_id' ~* (
          '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        )))
    -- existing-manufacturer lineage: array of well-formed uuids. The 0–10
    -- bound stays, but when proposals ride along the COMBINED count (ids +
    -- proposed entries) must also fit the lineage cap — see below.
    and (f.v->>'manufacturer_ids' is null
      or (jsonb_typeof(f.v->'manufacturer_ids') = 'array'
        and jsonb_array_length(f.v->'manufacturer_ids') between 0 and 10
        and not exists (
          select 1
          from jsonb_array_elements_text(f.v->'manufacturer_ids') as lineage_id
          where lineage_id !~* (
            '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          )
        )))
    -- proposed NEW manufacturers: [{name, position}, …]. Each entry is an
    -- object with exactly the keys name (1–80 chars after trim) and position
    -- (integer 0–9, < ids + proposals); positions are unique; ids + proposals
    -- ≤ 10 so the merged lineage fits the cap. positions encode the slot in
    -- the merged lineage — approval interleaves ids and proposals by position.
    and (f.v->'proposed_manufacturers' is null
      or (
        jsonb_typeof(f.v->'proposed_manufacturers') = 'array'
        and jsonb_array_length(f.v->'proposed_manufacturers') between 1 and 10
        and (f.v->'manufacturer_ids' is null
          or jsonb_array_length(f.v->'manufacturer_ids')
            + jsonb_array_length(f.v->'proposed_manufacturers') between 0 and 10)
        and not exists (
          select 1
          from jsonb_array_elements(f.v->'proposed_manufacturers') as pm
          where jsonb_typeof(pm) <> 'object'
            or not (pm ? 'name')
            or jsonb_typeof(pm->'name') <> 'string'
            or char_length(btrim(pm->>'name')) not between 1 and 80
            or not (pm ? 'position')
            or jsonb_typeof(pm->'position') <> 'number'
            or (pm->>'position')::numeric <> trunc((pm->>'position')::numeric)
            or (pm->>'position')::numeric not between 0 and 9
            or (pm->>'position')::numeric
              >= (case
                    when jsonb_typeof(f.v->'manufacturer_ids') = 'array'
                      then jsonb_array_length(f.v->'manufacturer_ids')
                    else 0
                  end)
                + jsonb_array_length(f.v->'proposed_manufacturers')
            or exists (
              select 1
              from jsonb_object_keys(pm) as pm_key
              where pm_key not in ('name', 'position')
            )
        )
        and (
          select count(distinct pm->>'position')
          from jsonb_array_elements(f.v->'proposed_manufacturers') as pm
        ) = jsonb_array_length(f.v->'proposed_manufacturers')
      ))
    -- park location for a not-yet-existing park: only when park_id is null
    -- (free-text park name). Optional text fields trim to 1–120 chars;
    -- coordinates mirror the parks lat/lng check constraints. JSON null
    -- counts as "absent" for each field, matching the other optional keys.
    and (f.v->'park_location' is null
      or (
        p_park_id is null
        and jsonb_typeof(f.v->'park_location') = 'object'
        and (f.v->'park_location' ?| array['city', 'region', 'country', 'lat', 'lng'])
        and not exists (
          select 1
          from jsonb_object_keys(f.v->'park_location') as loc_key
          where loc_key not in ('city', 'region', 'country', 'lat', 'lng')
        )
        and (f.v->'park_location'->>'city' is null
          or (jsonb_typeof(f.v->'park_location'->'city') = 'string'
            and char_length(btrim(f.v->'park_location'->>'city')) between 1 and 120))
        and (f.v->'park_location'->>'region' is null
          or (jsonb_typeof(f.v->'park_location'->'region') = 'string'
            and char_length(btrim(f.v->'park_location'->>'region')) between 1 and 120))
        and (f.v->'park_location'->>'country' is null
          or (jsonb_typeof(f.v->'park_location'->'country') = 'string'
            and char_length(btrim(f.v->'park_location'->>'country')) between 1 and 120))
        and (f.v->'park_location'->>'lat' is null
          or (jsonb_typeof(f.v->'park_location'->'lat') = 'number'
            and (f.v->'park_location'->>'lat')::numeric between -90 and 90))
        and (f.v->'park_location'->>'lng' is null
          or (jsonb_typeof(f.v->'park_location'->'lng') = 'number'
            and (f.v->'park_location'->>'lng')::numeric between -180 and 180))
      ))
    -- descriptive scalars (kind='new' may now send these too)
    and (f.v->>'status' is null
      or f.v->>'status' in (
        'operating', 'defunct', 'sbno', 'under_construction', 'relocated', 'unknown'
      ))
    and (f.v->>'model' is null
      or (jsonb_typeof(f.v->'model') = 'string'
        and char_length(f.v->>'model') between 1 and 120))
    and (f.v->>'type' is null
      or (jsonb_typeof(f.v->'type') = 'string'
        and char_length(f.v->>'type') between 1 and 120))
    and (f.v->>'name' is null
      or (jsonb_typeof(f.v->'name') = 'string'
        and char_length(f.v->>'name') between 1 and 120))
    and (f.v->>'opening_date' is null
      -- Month/day ranges are bounded; impossible calendar dates (e.g. Feb 30)
      -- fail the cast and abort the statement — still a rejection, just loud.
      or (f.v->>'opening_date' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        and (f.v->>'opening_date')::date between '1800-01-01' and '2100-01-01'))
  from f
$$;
