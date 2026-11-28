# Third-party components and licenses

Agenvous is distributed as source only. No third-party source code is vendored in this
repository; Go modules are fetched from the Go module proxy at build time and verified
against `go.sum`. This file records the reviewed license and attribution inventory for
the pinned dependency set.

Review basis: `go list -m all`, `go list -deps ./cmd/agenvousd`, and the exact pinned
module archives in the Go module cache. Versions are pinned by `go.mod` and `go.sum`.
The complete upstream notice files remain available in the pinned modules, notably
`LICENSE-3RD-PARTY.md` in `modernc.org/libc` and `modernc.org/sqlite`. No reviewed
runtime dependency imposes a license incompatible with distributing this source under
Apache-2.0.

## Runtime build graph

These modules are compiled into `agenvousd` when it is built from this source.

| Module | Version | License | Copyright |
|---|---|---|---|
| github.com/dustin/go-humanize | v1.1.0 | MIT | Copyright (c) 2005-2008 Dustin Sallings |
| github.com/google/uuid | v1.6.0 | BSD-3-Clause | Copyright (c) 2009,2014 Google Inc. |
| github.com/gorilla/websocket | v1.5.3 | BSD-2-Clause | Copyright (c) 2013 The Gorilla WebSocket Authors |
| github.com/remyoudompheng/bigfft | v0.0.0-20230129092748-24d4a6f8daec | BSD-3-Clause | Copyright (c) 2012 The Go Authors |
| golang.org/x/sys | v0.49.0 | BSD-3-Clause; Go PATENTS grant | Copyright 2009 The Go Authors |
| modernc.org/libc | v1.80.1 | BSD-3-Clause | Copyright (c) 2017 The Libc Authors |
| modernc.org/mathutil | v1.7.1 | BSD-3-Clause | Copyright (c) 2014 The mathutil Authors |
| modernc.org/memory | v1.12.1 | BSD-3-Clause | Copyright (c) 2017 The Memory Authors |
| modernc.org/sqlite | v1.62.0 | BSD-3-Clause | Copyright (c) 2017 The Sqlite Authors |

The Go toolchain and standard library are licensed under BSD-3-Clause with the Go
PATENTS grant. They are not distributed in this repository.

### Embedded upstream material

`modernc.org/sqlite` embeds a Go translation of SQLite 3.54.1. SQLite is dedicated to
the public domain; the dedication text is reproduced below. The SQLite vector extension
(`sqlite-vec`) and the Go-filesystem VFS bridge are not imported by Agenvous and are not
linked into `agenvousd`.

`modernc.org/libc` contains material derived from Go, musl libc, go-netdb and
NixOS/nixpkgs. Their notices are reproduced below. `modernc.org/memory` also carries
Go-derived and `mmap-go` notices.

## Module graph not compiled into the relay

The following modules are present in the module graph (and therefore in `go.sum`) but
are not compiled into `agenvousd`. They are listed for inventory completeness and are
not redistributed by this repository.

| Module | Version | License |
|---|---|---|
| github.com/google/pprof | v0.0.0-20261016150608-1facf8f91b50 | Apache-2.0 |
| github.com/hashicorp/golang-lru/v2 | v2.0.7 | MPL-2.0; BSD-3-Clause for `simplelru` |
| github.com/mattn/go-isatty | v0.0.24 | MIT |
| github.com/ncruces/go-strftime | v1.1.0 | MIT |
| golang.org/x/mod | v0.42.0 | BSD-3-Clause; Go PATENTS grant |
| golang.org/x/sync | v0.24.0 | BSD-3-Clause; Go PATENTS grant |
| golang.org/x/tools | v0.52.0 | BSD-3-Clause; Go PATENTS grant |
| modernc.org/cc/v4 | v4.30.6-0.20261101114202-1b9d1a076f6b | BSD-3-Clause |
| modernc.org/ccgo/v4 | v4.38.1 | BSD-3-Clause |
| modernc.org/fileutil | v1.4.0 | BSD-3-Clause |
| modernc.org/gc/v2 | v2.6.5 | BSD-3-Clause |
| modernc.org/gc/v3 | v3.2.0 | BSD-3-Clause |
| modernc.org/goabi0 | v0.2.0 | BSD-3-Clause |
| modernc.org/opt | v0.2.0 | BSD-3-Clause |
| modernc.org/sortutil | v1.2.1 | BSD-3-Clause |
| modernc.org/strutil | v1.2.1 | BSD-3-Clause |
| modernc.org/token | v1.1.0 | BSD-3-Clause |

The only MPL-2.0 component in the graph is `github.com/hashicorp/golang-lru/v2`. It is
not compiled into `agenvousd` and no part of it is distributed here, so its file-level
copyleft obligations are not triggered by this release.

## License texts

### MIT License

Used by github.com/dustin/go-humanize, github.com/mattn/go-isatty,
github.com/ncruces/go-strftime, musl libc, go-netdb and NixOS/nixpkgs.

Copyright notices: Copyright (c) 2005-2008 Dustin Sallings; Copyright (c) Yasuhiro
MATSUMOTO; Copyright (c) 2022 Nuno Cruces; Copyright (c) 2005-2020 Rich Felker, et al.;
Copyright (c) 2012 Dominik Honnef; Copyright (c) 2003-2025 Eelco Dolstra and the
Nixpkgs/NixOS contributors.

```
Permission is hereby granted, free of charge, to any person obtaining a copy of this
software and associated documentation files (the "Software"), to deal in the Software
without restriction, including without limitation the rights to use, copy, modify,
merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be included in all copies
or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR
THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### BSD 2-Clause License

Used by github.com/gorilla/websocket.

Copyright (c) 2013 The Gorilla WebSocket Authors. All rights reserved.

```
Redistribution and use in source and binary forms, with or without modification, are
permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of
   conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list
   of conditions and the following disclaimer in the documentation and/or other
   materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### BSD 3-Clause License

Used by github.com/google/uuid, github.com/remyoudompheng/bigfft, golang.org/x/sys,
golang.org/x/mod, golang.org/x/sync, golang.org/x/tools, modernc.org/libc,
modernc.org/mathutil, modernc.org/memory, modernc.org/sqlite, the other modernc.org
modules and Go.

Copyright notices: Copyright (c) 2009,2014 Google Inc.; Copyright (c) 2012 The Go
Authors; Copyright 2009 The Go Authors; Copyright (c) 2017 The Libc Authors; Copyright
(c) 2014 The mathutil Authors; Copyright (c) 2014 The mersenne Authors; Copyright (c)
2017 The Memory Authors; Copyright (c) 2011, Evan Shaw; Copyright (c) 2017 The Sqlite
Authors; Copyright (c) 2014 The CC Authors; Copyright (c) 2017 The CCGO Authors;
Copyright (c) 2014 The fileutil Authors; Copyright (c) 2016 The GC Authors; Copyright (c)
2025 The goabi0 Authors; Copyright (c) 2019 The Opt Authors; Copyright (c) 2014 The
sortutil Authors; Copyright (c) 2014 The strutil Authors.

```
Redistribution and use in source and binary forms, with or without modification, are
permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of
   conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list
   of conditions and the following disclaimer in the documentation and/or other
   materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors may be
   used to endorse or promote products derived from this software without specific
   prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Go PATENTS grant

golang.org/x/sys, golang.org/x/mod, golang.org/x/sync, golang.org/x/tools and the Go
standard library carry the Go project's additional patent grant. The grant is published
at https://go.dev/PATENTS and is included with each module's `PATENTS` file.

### Apache License 2.0

Used by github.com/google/pprof (test-only; not compiled into `agenvousd`) and by
Agenvous itself. The full Apache-2.0 text is in [LICENSE](LICENSE).

### Mozilla Public License 2.0

Used by github.com/hashicorp/golang-lru/v2 (module graph only; not compiled into
`agenvousd` and not distributed here). The license text is published with the module and
at https://www.mozilla.org/MPL/2.0/.

### SQLite public domain dedication

```
SQLite Is Public Domain

All of the code and documentation in SQLite has been dedicated to the public
domain by the authors. All code authors, and representatives of the companies
they work for, have signed affidavits dedicating their contributions to the
public domain and originals of those signed affidavits are stored in a firesafe
at the main offices of Hwaci. Anyone is free to copy, modify, publish, use,
compile, sell, or distribute the original SQLite code, either in source code
form or as a compiled binary, for any purpose, commercial or non-commercial,
and by any means.

The previous paragraph applies to the deliverable code and documentation in
SQLite - those parts of the SQLite library that you actually bundle and ship
with a larger application. Some scripts used as part of the build process (for
example the "configure" scripts generated by autoconf) might fall under other
open-source licenses. Nothing from these build scripts ever reaches the final
deliverable SQLite library, however, and so the licenses associated with those
scripts should not be a factor in assessing your rights to copy and use the
SQLite library.

All of the deliverable code in SQLite has been written from scratch. No code
has been taken from other projects or from the open internet. Every line of
code can be traced back to its original author, and all of those authors have
public domain dedications on file. So the SQLite code base is clean and is
uncontaminated with licensed code from other projects.
```
