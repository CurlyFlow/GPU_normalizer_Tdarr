#!/usr/bin/env python3
from __future__ import annotations

import ast
import os
from pathlib import Path
import sys


MAX_LINES = int(os.environ.get('SOURCE_QUALITY_MAX_LINES', '1000'))
MAX_COMPLEXITY = int(os.environ.get('SOURCE_QUALITY_MAX_COMPLEXITY', '48'))
TEXT_SUFFIXES = {'.c', '.h', '.cu', '.cuh', '.js', '.mjs', '.cjs', '.py', '.sh'}


def python_complexity(node: ast.AST) -> int:
    score = 1
    pending = list(ast.iter_child_nodes(node))
    while pending:
        child = pending.pop()
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            continue
        if isinstance(child, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.IfExp, ast.Assert)):
            score += 1
        elif isinstance(child, ast.BoolOp):
            score += max(0, len(child.values) - 1)
        elif isinstance(child, ast.Try):
            score += len(child.handlers) + bool(child.orelse) + bool(child.finalbody)
        elif isinstance(child, ast.Match):
            score += len(child.cases)
        elif isinstance(child, ast.comprehension):
            score += 1 + len(child.ifs)
        pending.extend(ast.iter_child_nodes(child))
    return score


def python_module_name(root: Path, path: Path) -> str:
    relative = path.relative_to(root).with_suffix('')
    parts = list(relative.parts)
    if parts[-1] == '__init__':
        parts.pop()
    return '.'.join(parts)


def local_imports(tree: ast.AST) -> set[str]:
    imports = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            imports.add(node.module)
    return imports


def is_python_source(path: Path, text: str) -> bool:
    if path.suffix == '.py':
        return True
    if path.suffix != '' or not text.startswith('#!'):
        return False
    first_line = text.splitlines()[0].lower()
    return 'python' in first_line


def check_import_cycles(group_root: Path, python_trees: dict[Path, ast.AST]) -> list[str]:
    findings = []
    modules = {python_module_name(group_root, path): path for path in python_trees}
    graph = {
        module: {name for name in local_imports(python_trees[path]) if name in modules}
        for module, path in modules.items()
    }
    visiting = []
    visited = set()

    def visit(module: str):
        if module in visiting:
            cycle = visiting[visiting.index(module):] + [module]
            findings.append(f'{group_root}: Python import cycle: {" -> ".join(cycle)}')
            return
        if module in visited:
            return
        visiting.append(module)
        for dependency in sorted(graph[module]):
            visit(dependency)
        visiting.pop()
        visited.add(module)

    for module in sorted(graph):
        visit(module)
    return findings


def check_roots(roots: list[Path]) -> list[str]:
    findings = []
    seen: set[Path] = set()
    grouped_trees: dict[Path, dict[Path, ast.AST]] = {}
    for root in roots:
        candidates = [root] if root.is_file() else root.rglob('*')
        module_root = root.parent if root.is_file() else root
        for path in sorted(item for item in candidates if item.is_file() and (root.is_file() or item.suffix in TEXT_SUFFIXES or item.suffix == '')):
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            try:
                text = path.read_text(encoding='utf-8')
            except UnicodeDecodeError:
                continue
            if not root.is_file() and path.suffix == '' and not is_python_source(path, text):
                continue
            lines = text.count('\n') + bool(text and not text.endswith('\n'))
            if lines > MAX_LINES:
                findings.append(f'{path}: {lines} lines exceeds {MAX_LINES}')
            if not is_python_source(path, text):
                continue
            try:
                tree = ast.parse(text, filename=str(path))
            except SyntaxError as exc:
                findings.append(f'{path}:{exc.lineno}: Python syntax error: {exc.msg}')
                continue
            grouped_trees.setdefault(module_root, {})[path] = tree
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    complexity = python_complexity(node)
                    if complexity > MAX_COMPLEXITY:
                        findings.append(f'{path}:{node.lineno}: {node.name} complexity {complexity} exceeds {MAX_COMPLEXITY}')

    for group_root, python_trees in sorted(grouped_trees.items()):
        findings.extend(check_import_cycles(group_root, python_trees))
    return findings


def main() -> int:
    roots = [Path(arg) for arg in sys.argv[1:]]
    if not roots:
        print('source-quality: no source roots', file=sys.stderr)
        return 1
    if any(not (root.is_dir() or root.is_file()) for root in roots):
        print('source-quality: missing source input', file=sys.stderr)
        return 1
    findings = check_roots(roots)
    if findings:
        print('source-quality failed:\n' + '\n'.join(f'- {finding}' for finding in findings), file=sys.stderr)
        return 1
    print(f'source-quality passed: roots={len(roots)} max_lines={MAX_LINES} max_python_complexity={MAX_COMPLEXITY}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
