#!/usr/bin/env python3
import json
import re
import sys

import requests
from bs4 import BeautifulSoup


def main():
    payload = json.load(sys.stdin)
    url = str(payload.get('url') or '').strip()
    max_chars = min(max(int(payload.get('max_chars') or 12000), 500), 50000)
    if not url:
        print(json.dumps({'error': 'url is required'}))
        return

    headers = {
        'User-Agent': 'Mozilla/5.0 (compatible; TurboBot/1.0; +https://localhost)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
    }

    response = requests.get(url, headers=headers, timeout=20)
    response.raise_for_status()
    content_type = response.headers.get('content-type', '')

    if 'html' not in content_type.lower() and not response.text.lstrip().startswith('<'):
        text = response.text[:max_chars]
        print(json.dumps({
            'url': url,
            'status': response.status_code,
            'content_type': content_type,
            'text': text,
            'truncated': len(response.text) > max_chars,
        }))
        return

    soup = BeautifulSoup(response.text, 'html.parser')
    for tag in soup(['script', 'style', 'noscript', 'svg', 'iframe']):
        tag.decompose()

    title = (soup.title.string.strip() if soup.title and soup.title.string else '')
    text = soup.get_text(separator='\n', strip=True)
    text = re.sub(r'\n{3,}', '\n\n', text)
    truncated = len(text) > max_chars
    print(json.dumps({
        'url': url,
        'status': response.status_code,
        'content_type': content_type,
        'title': title,
        'text': text[:max_chars],
        'truncated': truncated,
    }))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(0)
