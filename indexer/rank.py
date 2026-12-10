"""Ranks the files of a repo with networkx PageRank. Called by rank.ts: JSON in on stdin, JSON out on stdout.

in:  {"nodes": [file, ...], "edges": [[from, to, weight], ...], "personalization": {file: w} | null,
      "candidates": [file, ...] (files allowed in the top list; all nodes when missing), "top": 10 (0/null = all)}
out: {"top": [[file, score], ...], "algorithm": "..."}
An edge from -> to means "from uses to" (import / call), so files many others depend on rank high.
"""
import json
import sys

import networkx as nx

data = json.load(sys.stdin)
graph = nx.DiGraph()
graph.add_nodes_from(data["nodes"])
graph.add_weighted_edges_from(data["edges"])
personalization = data.get("personalization") or None

try:
    ranks = nx.pagerank(graph, alpha=data.get("alpha", 0.85), weight="weight", personalization=personalization)
    algorithm = "networkx.pagerank"
except ImportError:                                                                                  
    from networkx.algorithms.link_analysis.pagerank_alg import _pagerank_python

    ranks = _pagerank_python(graph, alpha=data.get("alpha", 0.85), weight="weight", personalization=personalization)
    algorithm = "networkx pagerank (pure python, scipy not installed)"

candidates = set(data.get("candidates") or ranks)
top = sorted(((f, r) for f, r in ranks.items() if f in candidates), key=lambda item: item[1], reverse=True)[: data.get("top") or None]
json.dump({"top": top, "algorithm": algorithm}, sys.stdout)
