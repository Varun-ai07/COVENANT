"""Package setup for covenant-sdk-python."""

import re
from pathlib import Path

from setuptools import find_packages, setup


def _read_version() -> str:
    """Read __version__ from covenant_sdk/__init__.py.

    The package module is the single source of truth; the repo's
    scripts/check-versions.mjs asserts it matches the root package.json.
    """
    init = Path(__file__).parent / "covenant_sdk" / "__init__.py"
    match = re.search(r'^__version__\s*=\s*"([^"]+)"', init.read_text(), re.MULTILINE)
    if not match:
        raise RuntimeError("__version__ not found in covenant_sdk/__init__.py")
    return match.group(1)


setup(
    name="covenant-sdk",
    version=_read_version(),
    description="Python SDK for the COVENANT Autonomous Agent Enforcement Protocol",
    author="COVENANT",
    license="MIT",
    packages=find_packages(),
    package_data={"covenant_sdk": ["abis/*.json"]},
    include_package_data=True,
    python_requires=">=3.10",
    install_requires=[
        "web3>=6.0.0",
        "eth-account>=0.10.0",
    ],
    classifiers=[
        "Development Status :: 3 - Alpha",
        "Intended Audience :: Developers",
        "License :: OSI Approved :: MIT License",
        "Programming Language :: Python :: 3",
        "Programming Language :: Python :: 3.10",
        "Programming Language :: Python :: 3.11",
        "Programming Language :: Python :: 3.12",
        "Topic :: Software Development :: Libraries",
    ],
)
