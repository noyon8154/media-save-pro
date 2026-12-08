#!/usr/bin/env python3
"""Offline check: which installed yt-dlp extractor claims each URL (no network used)."""
import sys
from yt_dlp.extractor import gen_extractors
URLS = sys.argv[1:] or [
    "https://www.youtube.com/watch?v=BaW_jenozKc", "https://www.youtube.com/shorts/abcdefghijk",
    "https://www.facebook.com/watch/?v=123456789", "https://www.instagram.com/reel/Cabcdefghij/",
    "https://www.tiktok.com/@user/video/7000000000000000000", "https://x.com/user/status/1234567890",
    "https://twitter.com/user/status/1234567890", "https://vimeo.com/76979871",
    "https://www.dailymotion.com/video/x7tgad0", "https://soundcloud.com/user/track", "https://www.twitch.tv/videos/123456",
    "https://www.reddit.com/r/videos/comments/abc123/title/", "https://www.bilibili.com/video/BV1xx411c7mD",
    "https://archive.org/details/test", "https://example.com/media/sample.mp4", "https://example.com/not-a-video-page",
]
exts = [e for e in gen_extractors() if e.ie_key() != "Generic"]
generic = [e for e in gen_extractors() if e.ie_key() == "Generic"][0]
print(f"{len(exts)} dedicated extractors + generic")
for u in URLS:
    hit = next((e.ie_key() for e in exts if e.suitable(u)), None)
    print(f"{'dedicated' if hit else 'generic  '}  {hit or 'Generic (direct/other)':28} {u}")
