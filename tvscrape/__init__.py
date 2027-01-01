"""TradingView /scripts/ 策略爬虫。

对外主入口：``from tvscrape import Crawler``
"""

from .api import (
    SCRIPT_TYPES,
    SORTS,
    Crawler,
    DiscoverResult,
    EnrichResult,
    FetchResult,
)

__version__ = "0.2.0"

__all__ = [
    "Crawler",
    "DiscoverResult",
    "FetchResult",
    "EnrichResult",
    "SCRIPT_TYPES",
    "SORTS",
    "__version__",
]
