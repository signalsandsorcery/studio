# GUI Options for SQLite Inspection

## 1. DB Browser for SQLite (Free, Cross-platform)
**Download:** https://sqlitebrowser.org/

Best for visual inspection with JSON support:
- Can view and edit data
- JSON syntax highlighting
- Export capabilities

**Location:** `~/Library/Application Support/signals-and-sorcery/sas-music-engine.db`

## 2. TablePlus (Mac, Premium with free tier)
**Download:** https://tableplus.com/

Professional database GUI with excellent JSON support:
- JSON tree view
- SQL query builder
- Dark mode
- Multiple tabs

## 3. DataGrip (JetBrains, Premium)
Since you use IntelliJ, you might have access to DataGrip or can use IntelliJ Ultimate's database tools.

## 4. VS Code SQLite Extension
If you use VS Code:
1. Install "SQLite" extension by alexcvzz
2. Command Palette → "SQLite: Open Database"
3. Navigate to the db file
4. Use the explorer to browse tables

## Quick SQL Queries for JSON Inspection

```sql
-- Format JSON for readability
SELECT json_pretty(state_json) FROM song_states LIMIT 1;

-- Extract nested values
SELECT
    json_extract(state_json, '$.name') as name,
    json_extract(state_json, '$.key') as key,
    json_each.key as section_id,
    json_each.value as section_data
FROM song_states, json_each(json_extract(state_json, '$.sections'))
WHERE song_id = 'your_song_id';

-- Search within JSON
SELECT * FROM song_states
WHERE json_extract(state_json, '$.key') = 'C';
```