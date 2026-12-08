ALTER TABLE research.records ADD COLUMN discovery_source_id text;

UPDATE research.records AS record
SET discovery_source_id = (
  SELECT source.id
  FROM research.source_health AS source
  WHERE source.last_success IS NOT NULL
    AND record.checked_at <= source.last_success
    AND left(record.id, length(source.id) + 1) = source.id || '-'
  ORDER BY length(source.id) DESC, source.id
  LIMIT 1
)
WHERE record.record_type = 'lead'
  AND record.status IN ('unresolved', 'pending', 'withdrawn')
  AND EXISTS (
    SELECT 1
    FROM research.source_health AS source
    WHERE source.last_success IS NOT NULL
      AND record.checked_at <= source.last_success
      AND left(record.id, length(source.id) + 1) = source.id || '-'
  );
