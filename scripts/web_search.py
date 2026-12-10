#!/usr/bin/env python3
import json
import sys

from ddgs import DDGS


def main():
    payload = json.load(sys.stdin)
    query = str(payload.get('query') or '').strip()
    num_results = min(max(int(payload.get('num_results') or 5), 1), 10)
    if not query:
        print(json.dumps({'error': 'query is required', 'results': []}))
        return

    results = []
    with DDGS() as ddgs:
        for item in ddgs.text(query, max_results=num_results, safesearch='moderate'):
            results.append({
                'title': item.get('title') or '',
                'url': item.get('href') or item.get('url') or '',
                'snippet': item.get('body') or item.get('snippet') or '',
            })

    print(json.dumps({
        'query': query,
        'count': len(results),
        'results': results,
    }))


if __name__ == '__main__':
    main()
