"""Resolve literal local CommonJS edges without executing producer code."""

import graphlib
import posixpath
import re


REQUIRE = re.compile(r'''\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)''')


def require_acyclic(graph, domain):
    try:
        graph.prepare()
    except graphlib.CycleError as error:
        raise ValueError(f'{domain} dependency cycle: ' + ' -> '.join(error.args[1])) from error


def javascript_closure(entrypoint, inventory, read_source):
    remaining, result = [entrypoint], set()
    graph = graphlib.TopologicalSorter()
    while remaining:
        name = remaining.pop()
        if name in result:
            continue
        if name not in inventory or not name.endswith('.js'):
            raise ValueError('Unknown artifact JavaScript dependency')
        result.add(name)
        for reference in REQUIRE.findall(read_source(name)):
            base = posixpath.normpath(posixpath.join(posixpath.dirname(name), reference))
            if base.startswith(('..', '/')):
                raise ValueError('Undeclared dependency outside the plugin source')
            selected = {item for item in (base, f'{base}.js', f'{base}/index.js') if item in inventory}
            if len(selected) != 1:
                raise ValueError('Ambiguous or absent artifact dependency')
            dependency = selected.pop()
            graph.add(name, dependency)
            remaining.append(dependency)
    require_acyclic(graph, 'JavaScript')
    return result
