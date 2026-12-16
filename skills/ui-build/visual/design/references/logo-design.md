# Logo Design Reference

AI-powered logo design with 55+ styles, 30 color palettes, 25 industry guides. Uses Gemini Nano Banana models.

## Scripts

| Script | Purpose |
|--------|---------|
| `scripts/logo/search.py` | Search styles, colors, industries; generate design briefs |
| `scripts/logo/generate.py` | Generate logos with Gemini Nano Banana |
| `scripts/logo/core.py` | BM25 search engine for logo data |

## Commands

### Design Brief (Start Here)

```bash
python ~/.agents/skills/ui-build/visual/design/scripts/logo/search.py "tech startup modern" --design-brief -p "BrandName"
```

### Search Domains

```bash
# Styles
python ~/.agents/skills/ui-build/visual/design/scripts/logo/search.py "minimalist clean" --domain style

# Color palettes
python ~/.agents/skills/ui-build/visual/design/scripts/logo/search.py "tech professional" --domain color

# Industry guidelines
python ~/.agents/skills/ui-build/visual/design/scripts/logo/search.py "healthcare medical" --domain industry
```

### Generate Logo

**ALWAYS** use white background for output logos.

```bash
python ~/.agents/skills/ui-build/visual/design/scripts/logo/generate.py --brand "TechFlow" --style minimalist --industry tech
python ~/.agents/skills/ui-build/visual/design/scripts/logo/generate.py --prompt "coffee shop vintage badge" --style vintage
```

Options: `--style`, `--industry`, `--prompt`

## Available Styles

| Category | Styles |
|----------|--------|
| General | Minimalist, Wordmark, Lettermark, Pictorial Mark, Abstract Mark, Mascot, Emblem, Combination Mark |
| Aesthetic | Vintage/Retro, Art Deco, Luxury, Playful, Corporate, Organic, Neon, Grunge, Watercolor |
| Modern | Gradient, Flat Design, 3D/Isometric, Geometric, Line Art, Duotone, Motion-Ready |
| Clever | Negative Space, Monoline, Split/Fragmented, Responsive/Adaptive |

## Color Psychology

| Color | Psychology | Best For |
|-------|------------|----------|
| Blue | Trust, stability | Finance, tech, healthcare |
| Green | Growth, natural | Eco, wellness, organic |
| Red | Energy, passion | Food, sports, entertainment |
| Gold | Luxury, premium | Fashion, jewelry, hotels |
| Purple | Creative, innovative | Beauty, creative, tech |

## Industry Defaults

| Industry | Style | Colors | Typography |
|----------|-------|--------|------------|
| Tech | Minimalist, Abstract | Blues, purples, gradients | Geometric sans |
| Healthcare | Professional, Line Art | Blues, greens, teals | Clean sans |
| Finance | Corporate, Emblem | Navy, gold | Serif or clean sans |
| Food | Vintage Badge, Mascot | Warm reds, oranges | Friendly, script |
| Fashion | Wordmark, Luxury | Black, gold, white | Elegant serif |

## Workflow

1. Generate design brief → `scripts/logo/search.py --design-brief`
2. Generate logo variations → `scripts/logo/generate.py --brand --style --industry`
3. Ask user about HTML preview → `AskUserQuestion` tool
4. If yes, invoke `/ui-ux-pro-max` for HTML gallery

## Detailed References

- `references/logo-style-guide.md` - Detailed style descriptions
- `references/logo-color-psychology.md` - Color meanings and combinations
- `references/logo-prompt-engineering.md` - AI generation prompts

## Setup

密钥走配置注册表，不要往仓库或技能正文里写真实值：

```bash
export GEMINI_API_KEY="<从 Google AI Studio 取的密钥>"   # 写进 shell profile 或 runtime env 文件；旧名 GOOGLE_API_KEY 仍认
pip install google-genai
```

- 配置键 `secrets.gemini.api-key`（环境变量 `GEMINI_API_KEY`，别名 `GOOGLE_API_KEY`）；申请入口 https://aistudio.google.com/apikey
- 密钥只放环境变量或 runtime 配置文件，**不要写进 `~/.agents/config/local.json`、技能正文或仓库**
- 核对当前解析结果：在仓库根执行 `node tools/lib/config.mjs get secrets.gemini.api-key --json`
- 下面命令里的 `"your-key"` 属占位符，照抄不会生效
