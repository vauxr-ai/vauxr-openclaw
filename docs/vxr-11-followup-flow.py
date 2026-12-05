"""Run python3 docs/vxr-11-followup-flow.py to regenerate the adjacent SVG."""
from html import escape
from pathlib import Path

steps = [
    ("1. A trusted update arrives", "A peer session or subagent wakes the device’s conversation."),
    ("2. Vauxr checks the device", "It must be the exact connected device, with no active voice turn."),
    ("3. The assistant sends one spoken reply", "It keeps its voice prompt and summarizes in its own words."),
]
parts = ['''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 430" width="680" height="430" role="img" aria-labelledby="title desc">
  <title id="title">How an update reaches your Vauxr device</title>
  <desc id="desc">A trusted update wakes the device’s conversation. Vauxr checks the exact connected device, then the assistant can send one spoken reply. If voice is unavailable, it replies in chat without retrying or switching devices.</desc>
  <defs>
    <marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#78b7f5"/></marker>
  </defs>
  <rect width="680" height="430" rx="20" fill="#101a2e"/>
  <g fill="none" stroke="#78b7f5" stroke-width="2" marker-end="url(#arrow)">
    <path d="M340 149V171"/><path d="M340 248V270"/>
  </g>
  <g font-family="system-ui, sans-serif" fill="#eff6ff">
    <text x="36" y="49" font-size="26" font-weight="700">How an update reaches your Vauxr device</text>''']
for index, (heading, detail) in enumerate(steps):
    y = 72 + index * 99
    parts.extend([
        f'    <rect x="36" y="{y}" width="608" height="77" rx="12" fill="#192c47" stroke="#40648c"/>',
        f'    <text x="60" y="{y + 29}" font-size="19" font-weight="700">{escape(heading)}</text>',
        f'    <text x="60" y="{y + 56}" font-size="16" fill="#d4e3f9">{escape(detail)}</text>',
    ])
parts.extend([
    '    <text x="36" y="387" font-size="17" font-weight="700">No voice? Reply in the same chat.</text>',
    '    <text x="36" y="410" font-size="16" fill="#d4e3f9">Do not retry or switch devices.</text>',
    '  </g>\n</svg>\n',
])
Path(__file__).with_suffix(".svg").write_text("\n".join(parts), encoding="utf-8")
