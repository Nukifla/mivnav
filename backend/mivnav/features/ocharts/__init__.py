# SPDX-License-Identifier: GPL-2.0-only
"""o-charts (oeSENC/OESU) support: encrypted chart sets served on demand, ported
from AvNav's ochartsng (GPLv2). Decoded cells live only in memory and are never
written to disk. Rendered tiles are, in an encrypted cache that opens only after a
startup licence check; see .disk_tiles and .licence.
"""
