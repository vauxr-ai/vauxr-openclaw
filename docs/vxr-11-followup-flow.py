"""Run python3 docs/vxr-11-followup-flow.py to regenerate the SVG beside this file."""
from html import escape
from pathlib import Path

parts = ['''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 464" width="920" height="464" role="img" aria-labelledby="title desc">
  <title id="title">How a detached cross-session wake can speak once</title>
  <desc id="desc">Verify the receiving conversation and connected device before claiming one send. Consult and transcript recording stay separate from playback. Settle the dispatcher before releasing the voice turn.</desc>
  <defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0L8 4L0 8Z" fill="#78b7f5"/></marker></defs>
  <rect width="920" height="464" rx="20" fill="#101a2e"/>
  <g stroke="#78b7f5" stroke-width="2" fill="none" marker-end="url(#arrow)">
    <path d="M290 145H326"/><path d="M590 145H626"/>
    <path d="M460 194V222H140V242"/><path d="M760 194V242"/>
  </g>
  <g font-family="system-ui, sans-serif" fill="#eff6ff">
    <text x="30" y="48" font-size="25" font-weight="700">One spoken follow-up to the receiving conversation’s device</text>
    <text x="30" y="76" font-size="16" fill="#a8bcd8">Detached path only · ordinary voice replies stay on their active turn</text>''']

# Each row is a node: position, size, heading, and two lines of copy.
nodes = [
    (30, 96, 260, "Trusted cross-session wake", "Includes yielded completion", "Not an automatic chat snapshot"),
    (330, 96, 260, "Verify exact target", "Receiving session + online ID", "No live turn on that device"),
    (630, 96, 260, "Claim one explicit send", "Same producer session + ID", "Authenticated agent.followup"),
    (30, 246, 370, "If verification fails: no speech", "Names and offline devices are not targets.", "Keep the reply in chat."),
    (520, 246, 370, "Server checks playback route", "Held confirms custody, not sound.", "Do not retry an uncertain send."),
    (30, 354, 420, "Realtime record and consult", "Fresh commits refresh chat. Consult can yield", "without opening a second spoken reply."),
    (470, 354, 420, "Before releasing a voice turn", "Settle the reply dispatcher so later wakes", "and chat reset are not held by the old turn."),
]
for x, y, width, heading, first, second in nodes:
    parts.append(f'    <rect x="{x}" y="{y}" width="{width}" height="98" rx="12" fill="#192c47" stroke="#40648c"/>')
    for offset, size, copy in [(30, 17, heading), (56, 15, first), (78, 15, second)]:
        style = 'font-weight="700"' if offset == 30 else 'fill="#c2d3eb"'
        parts.append(f'    <text x="{x+20}" y="{y+offset}" font-size="{size}" {style}>{escape(copy)}</text>')
parts.append("  </g>\n</svg>\n")
Path(__file__).with_suffix(".svg").write_text("\n".join(parts), encoding="utf-8")
