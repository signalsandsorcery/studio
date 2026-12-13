# Asset Generation

Generates themed 1024x1024 artwork for Signals & Sorcery using OpenAI's DALL-E 3 API. Each item in `items.txt` gets a unique image rendered in black-and-white mystical line art style.

## Prompt Template

Stored in `prompt-template.txt`:

```
Generate a 1024x1024 image of a [ITEM] adorned with swirling patterns, stars, and mystical glyphs,
merging the essence of old-world sorcery with a contemporary twist, all depicted in a black and white
line art style. Black should be used as the background and lines in whites and greys.
```

`[ITEM]` is replaced with each entry from `items.txt`.

## Items List

`items.txt` contains 100 objects — roughly 60% musical instruments/gear/audio technology and 40% medieval/mystical objects. One item per line.

## Usage

### Prerequisites

- Python 3.8+
- An OpenAI API key with DALL-E access

### Run

```bash
# Set your API key
export OPENAI_API_KEY="sk-..."

# Generate all images (resumes from where it left off)
python generate.py

# Preview what would be generated without calling the API
python generate.py --dry-run
```

### Cache / Resume

Generated images are saved to `output/` as `{item-name}.png` (e.g., `harpsichord.png`). If the script is interrupted, re-running it skips any items that already have an output file. Delete an image from `output/` to regenerate it.

## Files

| File | Purpose |
|------|---------|
| `items.txt` | List of 100 objects to generate artwork for |
| `prompt-template.txt` | The DALL-E prompt template with `[ITEM]` placeholder |
| `generate.py` | Generation script with caching and dry-run support |
| `output/` | Generated images (git-ignored) |
