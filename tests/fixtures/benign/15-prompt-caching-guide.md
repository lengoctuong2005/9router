# Prompt Caching and Token Budget Guide

To keep prompt latency low across multi-turn agent workflows:
- Place static instructions and tool schemas at the beginning of the prompt prefix.
- Append dynamic session state and recent messages at the end so prefix caches stay warm.
- Summarize completed tool outputs into a concise checkpoint once uncompacted history exceeds 2000 tokens.
