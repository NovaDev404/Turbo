#!/usr/bin/env python3
import json
import sys

from ddgs import DDGS


def emit(payload):
    """Write one machine-readable response for the Node.js caller."""
    print(json.dumps(payload, ensure_ascii=False))


def main():
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        emit({
            "error": f"Invalid JSON input: {exc}",
            "count": 0,
            "results": [],
        })
        return 2

    if not isinstance(payload, dict):
        emit({
            "error": "Input must be a JSON object.",
            "count": 0,
            "results": [],
        })
        return 2

    query = str(payload.get("query") or "").strip()

    try:
        num_results = int(payload.get("num_results") or 5)
    except (TypeError, ValueError):
        num_results = 5

    num_results = min(max(num_results, 1), 10)

    if not query:
        emit({
            "error": "query is required",
            "count": 0,
            "results": [],
        })
        return 0

    results = []

    try:
        # DDGS can raise network/backend exceptions when a search provider is
        # unavailable. Keep those failures inside the JSON tool protocol so
        # the parent process never receives a Python traceback as its output.
        with DDGS(timeout=15) as ddgs:
            for item in ddgs.text(
                query,
                max_results=num_results,
                safesearch="moderate",
            ):
                if not isinstance(item, dict):
                    continue

                url = item.get("href") or item.get("url") or ""
                if not url:
                    continue

                results.append({
                    "title": str(item.get("title") or ""),
                    "url": str(url),
                    "snippet": str(item.get("body") or item.get("snippet") or ""),
                })

    except Exception as exc:
        emit({
            "query": query,
            "count": 0,
            "results": [],
            "error": f"Web search failed ({type(exc).__name__}): {exc}",
        })
        return 1

    emit({
        "query": query,
        "count": len(results),
        "results": results,
    })
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        emit({
            "error": "Web search was cancelled.",
            "count": 0,
            "results": [],
        })
        raise SystemExit(130)
