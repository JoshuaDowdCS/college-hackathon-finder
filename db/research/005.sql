CREATE UNIQUE INDEX reviewed_edition_identity ON research.reviewed_editions
((edition->>'event_key'), (edition->>'edition_key'));
