"""Minimal libarchive reader for the gateway's opt-in Linux workspace extractor.

libarchive does not write to the filesystem. Paths, budgets and publication are
enforced here; archive-provided modes, links, and timestamps are never applied.
"""
import ctypes as c
import ctypes.util
import json
import os
import re
import resource
import shutil
import stat
import sys
import time
import unicodedata

MARKER = ".cli2mcp-extract-marker"
STAGE = ".cli2mcp-extract-stage-"
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
TAR = 0x30000
FORMATS = {
    ".zip": (0x50000, 0), ".7z": (0xE0000, 0), ".tar": (TAR, 0),
    ".tar.gz": (TAR, 1), ".tgz": (TAR, 1),
    ".tar.bz2": (TAR, 2), ".tbz2": (TAR, 2),
    ".tar.xz": (TAR, 6), ".txz": (TAR, 6),
}


def safe_parts(path, hidden, directory=False):
    if directory:
        path = path.rstrip("/\\")
    if not path or len(path.encode()) > 4096:
        raise ValueError("invalid archive path")
    parts = re.split(r"[/\\]", path)
    if len(parts) > 64:
        raise ValueError("archive path has too many components")
    for part in parts:
        folded = part.casefold()
        if (not part or part in {".", ".."} or len(part.encode()) > 255
                or any(ord(ch) < 32 or ord(ch) == 127 or ch in ':*?"<>|' for ch in part)
                or part.endswith((" ", "."))
                or folded == MARKER or folded.startswith(STAGE)
                or re.fullmatch(r"con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]", folded.split(".")[0])):
            raise ValueError("invalid or unsafe archive path component")
        if not hidden and part.startswith("."):
            raise ValueError("hidden paths are disabled")
    return parts


def open_parent(rootfd, parts):
    fd = os.dup(rootfd)
    try:
        for part in parts:
            newfd = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = newfd
        return fd
    except BaseException:
        os.close(fd)
        raise


def load_api():
    libname = ctypes.util.find_library("archive")
    if not libname:
        raise ValueError("libarchive is required")
    lib = c.CDLL(libname)
    p, i, s = c.c_void_p, c.c_int, c.c_char_p
    signatures = {
        "archive_read_new": (p,), "archive_read_open_fd": (i, p, i, c.c_size_t),
        "archive_read_next_header": (i, p, c.POINTER(p)),
        "archive_read_data": (c.c_ssize_t, p, p, c.c_size_t),
        "archive_read_free": (i, p), "archive_error_string": (s, p),
        "archive_format": (i, p), "archive_filter_code": (i, p, i),
        "archive_filter_count": (i, p), "archive_entry_pathname_utf8": (s, p),
        "archive_entry_filetype": (c.c_uint, p), "archive_entry_size": (c.c_int64, p),
        "archive_entry_hardlink": (s, p), "archive_entry_symlink": (s, p),
        "archive_entry_is_encrypted": (i, p),
        "archive_read_has_encrypted_entries": (i, p),
        **{f"archive_read_support_format_{x}": (i, p) for x in ("zip_seekable", "tar", "7zip")},
        **{f"archive_read_support_filter_{x}": (i, p) for x in ("gzip", "bzip2", "xz")},
    }
    for name, (restype, *argtypes) in signatures.items():
        fn = getattr(lib, name)
        fn.restype, fn.argtypes = restype, argtypes
    return lib


def unpack(source, stagefd, expected, cfg):
    lib = load_api()
    archive = lib.archive_read_new()
    if not archive:
        raise ValueError("cannot initialize archive reader")

    def check(result):
        if result < 0:
            err = lib.archive_error_string(archive)
            raise ValueError(err.decode("utf-8", "replace") if err else "invalid archive")

    names, explicit = {}, set()
    directories = {()}
    nfiles = total = entries = 0
    try:
        format_reader = {TAR: "tar", 0x50000: "zip_seekable", 0xE0000: "7zip"}
        check(getattr(lib, "archive_read_support_format_" + format_reader[expected[0]])(archive))
        if expected[1]:
            check(getattr(lib, "archive_read_support_filter_" + {1: "gzip", 2: "bzip2", 6: "xz"}[expected[1]])(archive))
        check(lib.archive_read_open_fd(archive, source, 65536))
        entry = c.c_void_p()
        data = c.create_string_buffer(65536)
        while True:
            result = lib.archive_read_next_header(archive, c.byref(entry))
            check(result)
            if ((lib.archive_format(archive) & 0xFF0000,
                 lib.archive_filter_code(archive, 0)) != expected
                    or lib.archive_filter_count(archive) != (2 if expected[1] else 1)):
                raise ValueError("archive contents do not match the requested format")
            if lib.archive_read_has_encrypted_entries(archive) > 0:
                raise ValueError("encrypted archives are not supported")
            if result == 1:  # ARCHIVE_EOF
                break
            entries += 1
            if entries > cfg["maxEntries"]:
                raise ValueError("archive entry limit exceeded")
            kind = lib.archive_entry_filetype(entry)
            if (kind not in (stat.S_IFREG, stat.S_IFDIR) or lib.archive_entry_hardlink(entry) is not None
                    or lib.archive_entry_symlink(entry) is not None or lib.archive_entry_is_encrypted(entry)):
                raise ValueError("archive contains links, encrypted entries or special files")
            raw = lib.archive_entry_pathname_utf8(entry)
            if raw is None:
                raise ValueError("archive path is not valid UTF-8")
            name = raw.decode("utf-8")
            # Standard tar writers may prepend './' or list the archive root.
            if expected[0] == TAR and name.startswith("./"):
                name = name[2:]
                if not name and kind == stat.S_IFDIR:
                    continue
            parts = tuple(safe_parts(name, cfg["hidden"], kind == stat.S_IFDIR))
            for index in range(1, len(parts) + 1):
                prefix = parts[:index]
                key = tuple(unicodedata.normalize("NFC", p).casefold() for p in prefix)
                tag = kind if index == len(parts) else stat.S_IFDIR
                old = names.setdefault(key, (prefix, tag))
                if old != (prefix, tag):
                    raise ValueError("archive paths conflict")
                if tag == stat.S_IFDIR and prefix not in directories:
                    if len(directories) + nfiles >= cfg["maxEntries"]:
                        raise ValueError("archive path count exceeded")
                    fd = open_parent(stagefd, prefix[:-1])
                    try:
                        os.mkdir(prefix[-1], 0o700, dir_fd=fd)
                    finally:
                        os.close(fd)
                    directories.add(prefix)
            if parts in explicit:
                raise ValueError("duplicate archive path")
            explicit.add(parts)
            if kind == stat.S_IFDIR:
                continue
            nfiles += 1
            if nfiles > cfg["maxFiles"] or nfiles + len(directories) > cfg["maxEntries"]:
                raise ValueError("archive file limit exceeded")
            declared = lib.archive_entry_size(entry)
            if not 0 <= declared <= min(cfg["maxFile"], cfg["maxBytes"] - total):
                raise ValueError("archive byte limit exceeded")
            fd = open_parent(stagefd, parts[:-1])
            try:
                out = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                with os.fdopen(out, "wb") as f:
                    length = 0
                    while True:
                        count = lib.archive_read_data(archive, data, len(data))
                        check(count)
                        if count == 0:
                            break
                        length += count
                        total += count
                        if length > declared or total > cfg["maxBytes"]:
                            raise ValueError("archive byte limit exceeded")
                        f.write(data.raw[:count])
                    if length != declared:
                        raise ValueError("archive entry size mismatch")
            finally:
                os.close(fd)

        # Bind each reserved marker to the directory we created. Tests and
        # cleanup use mtime, but never inherit any archive timestamp.
        completed = time.time()
        for parts in explicit:
            fd = open_parent(stagefd, parts[:-1])
            try:
                os.utime(parts[-1], (completed, completed), dir_fd=fd, follow_symlinks=False)
            finally:
                os.close(fd)
        for parts in directories:
            fd = open_parent(stagefd, parts)
            try:
                info = os.fstat(fd)
                marker = os.open(MARKER, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                with os.fdopen(marker, "w", encoding="ascii") as f:
                    f.write(f"{info.st_dev}:{info.st_ino}")
                os.utime(MARKER, (completed, completed), dir_fd=fd, follow_symlinks=False)
            finally:
                os.close(fd)
        return dict(files=nfiles, bytes=total)
    finally:
        lib.archive_read_free(archive)


def run(cfg):
    source = safe_parts(cfg["path"], cfg["hidden"])
    destination = safe_parts(cfg["destination"], cfg["hidden"])
    expected = next((v for k, v in FORMATS.items() if source[-1].lower().endswith(k)), None)
    if not expected:
        raise ValueError("unsupported archive extension")
    libc = c.CDLL(None, use_errno=True)
    rename = libc.renameat2
    rename.argtypes = [c.c_int, c.c_char_p, c.c_int, c.c_char_p, c.c_uint]
    rename.restype = c.c_int

    root = os.open(cfg["root"], DIR)
    source_parent = dest_parent = src = stagefd = None
    pending = None
    try:
        source_parent = open_parent(root, source[:-1])
        dest_parent = open_parent(root, destination[:-1])
        src = os.open(source[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_parent)
        info = os.fstat(src)
        if not stat.S_ISREG(info.st_mode) or info.st_size > cfg["maxFile"]:
            raise ValueError("source must be a regular archive within the file limit")
        magic = os.pread(src, 6, 0)
        if expected[0] == 0x50000 and magic[:4] not in (b"PK\x03\x04", b"PK\x05\x06"):
            raise ValueError("ZIP signature mismatch or unsupported ZIP variant")
        if expected[0] == 0xE0000 and magic != b"7z\xbc\xaf\x27\x1c":
            raise ValueError("7z signature mismatch")
        try:
            os.stat(destination[-1], dir_fd=dest_parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("destination already exists")
        stage_name = cfg["stage"]
        os.mkdir(stage_name, 0o700, dir_fd=root)
        pending = stage_name
        stagefd = os.open(pending, DIR, dir_fd=root)
        result = unpack(src, stagefd, expected, cfg)
        # Resolve the destination parent again from the pinned root and check
        # identity before atomic, no-replace publication.
        checkfd = open_parent(root, destination[:-1])
        try:
            if not os.path.samestat(os.fstat(checkfd), os.fstat(dest_parent)):
                raise ValueError("destination parent changed during extraction")
            if rename(root, os.fsencode(pending), checkfd, os.fsencode(destination[-1]), 1):
                raise OSError(c.get_errno(), "cannot publish archive (destination exists or filesystem does not support atomic publication)")
        finally:
            os.close(checkfd)
        pending = None
        return dict(path="/".join(destination), **result)
    finally:
        if pending:
            shutil.rmtree(pending, dir_fd=root, ignore_errors=True)
        for fd in (stagefd, src, source_parent, dest_parent, root):
            if fd is not None:
                os.close(fd)


if __name__ == "__main__":
    try:
        # Archive headers, solid archives and filter dictionaries can
        # otherwise allocate much more than the eventual output limit.
        ceiling = 768 * 1024 * 1024
        _, hard = resource.getrlimit(resource.RLIMIT_AS)
        if hard != resource.RLIM_INFINITY:
            ceiling = min(ceiling, hard)
        resource.setrlimit(resource.RLIMIT_AS, (ceiling, ceiling))
        print(json.dumps(run(json.load(sys.stdin))))
    except Exception as exc:
        print(("workspace: extraction failed: " + str(exc))[:500], file=sys.stderr)
        sys.exit(1)
