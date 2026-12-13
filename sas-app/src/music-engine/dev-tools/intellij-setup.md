# IntelliJ SQLite Setup for Music Engine

## Setting up SQLite in IntelliJ

1. **Open Database Tool Window**
   - View → Tool Windows → Database
   - Or press `Cmd+Shift+O` and search for "Database"

2. **Add SQLite Data Source**
   - Click the `+` icon → Data Source → SQLite
   - File path: `~/Library/Application Support/signals-and-sorcery/sas-music-engine.db`
   - Test Connection
   - Apply

3. **Useful Queries for JSON Inspection**

```sql
-- View all songs with formatted JSON
SELECT
    s.id,
    s.name,
    s.current_version,
    s.updated_at,
    json(ss.state_json) as song_data
FROM songs s
JOIN song_states ss ON s.id = ss.song_id AND s.current_version = ss.version;

-- Pretty print a specific song
SELECT json_pretty(state_json)
FROM song_states
WHERE song_id = 'your_song_id'
AND version = (SELECT current_version FROM songs WHERE id = 'your_song_id');

-- Extract just sections
SELECT
    song_id,
    json_extract(state_json, '$.sections') as sections
FROM song_states;

-- Find songs by key
SELECT
    s.id,
    s.name,
    json_extract(ss.state_json, '$.key') as song_key
FROM songs s
JOIN song_states ss ON s.id = ss.song_id AND s.current_version = ss.version
WHERE json_extract(ss.state_json, '$.key') = 'C';

-- View arrangement for a song
SELECT
    song_id,
    json_extract(state_json, '$.arrangement') as arrangement
FROM song_states
WHERE song_id = 'your_song_id';

-- Get all events for a song
SELECT
    id,
    event_type,
    json(event_data) as data,
    created_at
FROM song_events
WHERE song_id = 'your_song_id'
ORDER BY created_at DESC;
```

## IntelliJ JSON Viewer

After running queries, you can:
1. Right-click on a JSON cell
2. Choose "View Value" or press `Cmd+F2`
3. Select "JSON" format for syntax highlighting
4. Use "Reformat" to pretty-print