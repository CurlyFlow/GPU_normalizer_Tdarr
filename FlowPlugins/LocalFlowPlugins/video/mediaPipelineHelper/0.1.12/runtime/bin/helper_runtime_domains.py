"""Owner of the mediaPipelineHelper runtime import layout.

runtime/bin keeps the entrypoints, shared foundation modules and this file.
Every domain folder below it joins one flat module namespace: entrypoints
import this module first, then keep bare imports. Module stems stay unique
across folders.
"""
import sys
from pathlib import Path

BIN = Path(__file__).resolve().parent
DOMAINS = ('retirement', 'arr', 'publication', 'retention', 'rejection', 'scan')


def domain_paths():
    return [str(BIN / domain) for domain in DOMAINS]


def _install():
    paths = domain_paths()
    missing = [path for path in paths if path not in sys.path]
    # Keep runtime precedence: the domains follow runtime/bin, or lead when it is not on the path.
    at = sys.path.index(str(BIN)) + 1 if str(BIN) in sys.path else 0
    sys.path[at:at] = missing


_install()
