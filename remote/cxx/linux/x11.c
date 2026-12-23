#define _GNU_SOURCE
#include "x11.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <glob.h>
#include <pwd.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_DISPLAY_CANDIDATES 64
#define MAX_COOKIES 16
#define MAX_COOKIE_SIZE 256

typedef struct {
    const uint8_t *p;
    size_t n;
    size_t off;
    int bad;
} Cursor;

typedef struct {
    char path[108];
    int is_abstract;
} Endpoint;

typedef struct {
    uint8_t data[MAX_COOKIE_SIZE];
    int len;
} Cookie;

static void set_err(char *err, size_t errlen, const char *fmt, ...)
{
    if (!err || errlen == 0)
        return;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, errlen, fmt, ap);
    va_end(ap);
}

static uint16_t get16(const uint8_t *p)
{
    return (uint16_t)(p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint16_t be16(const uint8_t *p)
{
    return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}

static void put16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

static int write_all(int fd, const void *buf, size_t len)
{
    const uint8_t *p = buf;
    while (len > 0) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (n == 0)
            return -1;
        p += (size_t)n;
        len -= (size_t)n;
    }
    return 0;
}

static int read_all(int fd, void *buf, size_t len)
{
    uint8_t *p = buf;
    while (len > 0) {
        ssize_t n = recv(fd, p, len, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (n == 0) {
            errno = ECONNRESET;
            return -1;
        }
        p += (size_t)n;
        len -= (size_t)n;
    }
    return 0;
}

static void cursor_init(Cursor *c, const uint8_t *p, size_t n)
{
    c->p = p;
    c->n = n;
    c->off = 0;
    c->bad = 0;
}

static uint8_t cur_u8(Cursor *c)
{
    if (c->off + 1 > c->n) {
        c->bad = 1;
        return 0;
    }
    return c->p[c->off++];
}

static uint16_t cur_u16(Cursor *c)
{
    if (c->off + 2 > c->n) {
        c->bad = 1;
        return 0;
    }
    uint16_t v = get16(c->p + c->off);
    c->off += 2;
    return v;
}

static uint32_t cur_u32(Cursor *c)
{
    if (c->off + 4 > c->n) {
        c->bad = 1;
        return 0;
    }
    uint32_t v = get32(c->p + c->off);
    c->off += 4;
    return v;
}

static void cur_skip(Cursor *c, size_t n)
{
    if (c->off + n > c->n) {
        c->bad = 1;
        c->off = c->n;
        return;
    }
    c->off += n;
}

static int set_socket_timeout(int fd, int seconds)
{
    struct timeval tv;
    tv.tv_sec = seconds;
    tv.tv_usec = 0;
    if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) < 0)
        return -1;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) < 0)
        return -1;
    return 0;
}

static int connect_endpoint(const Endpoint *ep, int *outfd, char *err,
                            size_t errlen)
{
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        set_err(err, errlen, "socket() 失败: %s", strerror(errno));
        return -1;
    }
    set_socket_timeout(fd, 3);

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    socklen_t addrlen;
    if (ep->is_abstract) {
        size_t n = strlen(ep->path);
        if (n + 1 > sizeof(addr.sun_path)) {
            set_err(err, errlen, "X11 socket 路径过长");
            close(fd);
            return -1;
        }
        addr.sun_path[0] = '\0';
        memcpy(addr.sun_path + 1, ep->path, n);
        addrlen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + n);
    } else {
        if (strlen(ep->path) >= sizeof(addr.sun_path)) {
            set_err(err, errlen, "X11 socket 路径过长");
            close(fd);
            return -1;
        }
        strcpy(addr.sun_path, ep->path);
        addrlen = sizeof(addr);
    }

    if (connect(fd, (struct sockaddr *)&addr, addrlen) < 0) {
        set_err(err, errlen, "连接 %s%s 失败: %s",
                ep->is_abstract ? "@" : "", ep->path, strerror(errno));
        close(fd);
        return -1;
    }
    *outfd = fd;
    return 0;
}

static int parse_setup(const uint8_t *setup, size_t len, X11Display *dpy,
                       char *err, size_t errlen)
{
    Cursor c;
    cursor_init(&c, setup, len);

    (void)cur_u32(&c); /* release */
    (void)cur_u32(&c); /* resource id base */
    (void)cur_u32(&c); /* resource id mask */
    (void)cur_u32(&c); /* motion buffer size */
    uint16_t vendor_len = cur_u16(&c);
    (void)cur_u16(&c); /* maximum request length */
    uint8_t nscreens = cur_u8(&c);
    uint8_t nformats = cur_u8(&c);
    uint8_t image_byte_order = cur_u8(&c);
    (void)cur_u8(&c); /* bitmap bit order */
    (void)cur_u8(&c); /* scanline unit */
    (void)cur_u8(&c); /* scanline pad */
    dpy->min_keycode = cur_u8(&c);
    dpy->max_keycode = cur_u8(&c);
    cur_skip(&c, 4);
    if (c.bad) {
        set_err(err, errlen, "X11 setup 数据不完整");
        return -1;
    }

    if (c.off + vendor_len > c.n) {
        set_err(err, errlen, "X11 setup vendor 字段越界");
        return -1;
    }
    size_t vn = vendor_len < sizeof(dpy->vendor) - 1 ? vendor_len
                                                     : sizeof(dpy->vendor) - 1;
    memcpy(dpy->vendor, c.p + c.off, vn);
    dpy->vendor[vn] = '\0';
    cur_skip(&c, ((size_t)vendor_len + 3) & ~(size_t)3);

    typedef struct {
        uint8_t depth;
        uint8_t bpp;
        uint16_t pad;
    } Format;
    Format formats[16];
    int nf = 0;
    for (int i = 0; i < nformats; i++) {
        if (c.off + 8 > c.n) {
            set_err(err, errlen, "X11 pixmap format 越界");
            return -1;
        }
        if (nf < (int)(sizeof(formats) / sizeof(formats[0]))) {
            formats[nf].depth = c.p[c.off];
            formats[nf].bpp = c.p[c.off + 1];
            formats[nf].pad = get16(c.p + c.off + 2);
            nf++;
        }
        cur_skip(&c, 8);
    }

    if (nscreens < 1) {
        set_err(err, errlen, "X11 服务器没有 screen");
        return -1;
    }

    if (c.off + 40 > c.n) {
        set_err(err, errlen, "X11 screen 数据不完整");
        return -1;
    }
    size_t screen_off = c.off;
    dpy->root = cur_u32(&c);
    (void)cur_u32(&c); /* default colormap */
    (void)cur_u32(&c); /* white pixel */
    (void)cur_u32(&c); /* black pixel */
    (void)cur_u32(&c); /* current input masks */
    dpy->width = cur_u16(&c);
    dpy->height = cur_u16(&c);
    (void)cur_u16(&c); /* width mm */
    (void)cur_u16(&c); /* height mm */
    (void)cur_u16(&c); /* min maps */
    (void)cur_u16(&c); /* max maps */
    unsigned long root_visual = cur_u32(&c);
    (void)cur_u8(&c); /* backing store */
    (void)cur_u8(&c); /* save unders */
    uint8_t root_depth = cur_u8(&c);
    uint8_t ndepths = cur_u8(&c);
    if (c.bad) {
        set_err(err, errlen, "X11 screen 数据不完整");
        return -1;
    }

    dpy->depth = root_depth;
    dpy->image_lsb = (image_byte_order == 0);
    dpy->bpp = 0;
    dpy->scanline_pad = 32;
    for (int i = 0; i < nf; i++) {
        if (formats[i].depth == root_depth) {
            dpy->bpp = formats[i].bpp;
            dpy->scanline_pad = formats[i].pad;
            break;
        }
    }
    if (dpy->bpp == 0) {
        dpy->bpp = ((root_depth + 7) / 8) * 8;
    }
    if (dpy->scanline_pad == 0)
        dpy->scanline_pad = 32;
    if (dpy->width <= 0 || dpy->height <= 0) {
        set_err(err, errlen, "X11 screen 尺寸异常");
        return -1;
    }

    int found_visual = 0;
    for (int di = 0; di < ndepths; di++) {
        if (c.off + 8 > c.n)
            break;
        uint8_t depth = cur_u8(&c);
        cur_skip(&c, 1);
        uint16_t nvisuals = cur_u16(&c);
        cur_skip(&c, 4);
        if (c.bad)
            break;
        for (int vi = 0; vi < nvisuals; vi++) {
            if (c.off + 24 > c.n) {
                c.bad = 1;
                break;
            }
            unsigned long vid = cur_u32(&c);
            (void)cur_u8(&c); /* class */
            (void)cur_u8(&c); /* bits per rgb */
            (void)cur_u16(&c); /* colormap entries */
            unsigned long rm = cur_u32(&c);
            unsigned long gm = cur_u32(&c);
            unsigned long bm = cur_u32(&c);
            cur_skip(&c, 4);
            if (vid == root_visual && depth == root_depth) {
                dpy->red_mask = rm;
                dpy->green_mask = gm;
                dpy->blue_mask = bm;
                found_visual = 1;
            }
        }
        if (c.bad)
            break;
    }

    if (!found_visual) {
        if (dpy->depth >= 24) {
            dpy->red_mask = 0xff0000;
            dpy->green_mask = 0x00ff00;
            dpy->blue_mask = 0x0000ff;
        } else if (dpy->depth == 16) {
            dpy->red_mask = 0xf800;
            dpy->green_mask = 0x07e0;
            dpy->blue_mask = 0x001f;
        } else {
            set_err(err, errlen, "不支持的 X11 root visual (depth=%d)",
                    dpy->depth);
            return -1;
        }
    }

    (void)screen_off;
    if (dpy->bpp != 32 && dpy->bpp != 24 && dpy->bpp != 16) {
        set_err(err, errlen, "不支持的 X11 像素格式 (bpp=%d, depth=%d)",
                dpy->bpp, dpy->depth);
        return -1;
    }
    return 0;
}

static int do_handshake(int fd, const uint8_t *auth, int auth_len,
                        X11Display *dpy, int *auth_failed, char *err,
                        size_t errlen)
{
    uint8_t hdr[12];
    const char *auth_name = "MIT-MAGIC-COOKIE-1";
    uint16_t name_len = auth_len > 0 ? (uint16_t)strlen(auth_name) : 0;
    hdr[0] = 0x6c; /* little-endian client */
    put16(hdr + 2, 11);
    put16(hdr + 4, 0);
    put16(hdr + 6, name_len);
    put16(hdr + 8, (uint16_t)auth_len);
    put16(hdr + 10, 0);
    if (write_all(fd, hdr, sizeof(hdr)) < 0) {
        set_err(err, errlen, "发送 X11 握手失败: %s", strerror(errno));
        return -1;
    }
    if (name_len > 0) {
        uint8_t pad[4] = {0, 0, 0, 0};
        if (write_all(fd, auth_name, name_len) < 0 ||
            write_all(fd, pad, (4 - (name_len % 4)) % 4) < 0 ||
            write_all(fd, auth, (size_t)auth_len) < 0 ||
            write_all(fd, pad, (4 - ((size_t)auth_len % 4)) % 4) < 0) {
            set_err(err, errlen, "发送 X11 认证数据失败: %s", strerror(errno));
            return -1;
        }
    }

    uint8_t reply[8];
    if (read_all(fd, reply, sizeof(reply)) < 0) {
        set_err(err, errlen, "读取 X11 握手响应失败: %s", strerror(errno));
        return -1;
    }
    uint8_t status = reply[0];
    uint8_t reason_len = reply[1];
    uint16_t add_len = get16(reply + 6);
    size_t rest = ((size_t)reason_len + 3) & ~(size_t)3;
    rest += (size_t)add_len * 4;
    if (rest > 1024 * 1024) {
        set_err(err, errlen, "X11 握手响应异常过大");
        return -1;
    }
    uint8_t *buf = NULL;
    if (rest > 0) {
        buf = malloc(rest);
        if (!buf) {
            set_err(err, errlen, "内存不足");
            return -1;
        }
    }

    if (status != 1) {
        char reason[256] = "服务器拒绝了连接（可能认证失败）";
        int got = 0;
        if (buf && read_all(fd, buf, rest) == 0)
            got = 1;
        if (got && reason_len > 0) {
            size_t n = reason_len < sizeof(reason) - 1 ? reason_len
                                                        : sizeof(reason) - 1;
            memcpy(reason, buf, n);
            reason[n] = '\0';
            for (size_t i = 0; i < n; i++) {
                if ((unsigned char)reason[i] < 0x20)
                    reason[i] = ' ';
            }
        }
        if (auth_failed)
            *auth_failed = 1;
        set_err(err, errlen, "X11 认证失败 (%s)", reason);
        free(buf);
        return -1;
    }

    if (buf && read_all(fd, buf, rest) < 0) {
        set_err(err, errlen, "读取 X11 握手数据失败: %s", strerror(errno));
        free(buf);
        return -1;
    }
    int rc = parse_setup(buf, (size_t)add_len * 4, dpy, err, errlen);
    free(buf);
    return rc;
}

static int read_whole_file(const char *path, uint8_t **out, size_t *out_len)
{
    FILE *f = fopen(path, "rb");
    if (!f)
        return -1;
    if (fseek(f, 0, SEEK_END) < 0) {
        fclose(f);
        return -1;
    }
    long sz = ftell(f);
    if (sz < 0 || sz > 4 * 1024 * 1024) {
        fclose(f);
        return -1;
    }
    rewind(f);
    uint8_t *buf = malloc((size_t)sz + 1);
    if (!buf) {
        fclose(f);
        return -1;
    }
    size_t n = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    if (n != (size_t)sz) {
        free(buf);
        return -1;
    }
    *out = buf;
    *out_len = n;
    return 0;
}

static int parse_xauthority(const char *path, int display_num, Cookie *cookies,
                            int max)
{
    uint8_t *buf = NULL;
    size_t len = 0;
    if (read_whole_file(path, &buf, &len) < 0)
        return 0;

    char num[16];
    snprintf(num, sizeof(num), "%d", display_num);
    int count = 0;
    size_t off = 0;
    while (off + 2 <= len && count < max) {
        uint16_t family = be16(buf + off);
        off += 2;
        if (off + 2 > len)
            break;
        uint16_t addr_len = be16(buf + off);
        off += 2;
        if (off + addr_len + 2 > len)
            break;
        const uint8_t *addr = buf + off;
        (void)addr;
        off += addr_len;
        uint16_t number_len = be16(buf + off);
        off += 2;
        if (off + number_len + 2 > len)
            break;
        const uint8_t *number = buf + off;
        off += number_len;
        uint16_t name_len = be16(buf + off);
        off += 2;
        if (off + name_len + 2 > len)
            break;
        const uint8_t *name = buf + off;
        off += name_len;
        uint16_t data_len = be16(buf + off);
        off += 2;
        if (off + data_len > len)
            break;
        const uint8_t *data = buf + off;
        off += data_len;

        if (name_len != strlen("MIT-MAGIC-COOKIE-1") ||
            memcmp(name, "MIT-MAGIC-COOKIE-1", name_len) != 0)
            continue;
        if (number_len != strlen(num) || memcmp(number, num, number_len) != 0)
            continue;
        if (family != 0 && family != 256 && family != 65535)
            continue;
        if (data_len == 0 || data_len > MAX_COOKIE_SIZE)
            continue;

        memcpy(cookies[count].data, data, data_len);
        cookies[count].len = data_len;
        count++;
    }
    free(buf);
    return count;
}

static int load_cookies(int display_num, Cookie *cookies, int max)
{
    const char *env = getenv("XAUTHORITY");
    char path[4096];
    if (env && *env) {
        snprintf(path, sizeof(path), "%s", env);
    } else {
        const char *home = getenv("HOME");
        if (!home || !*home) {
            struct passwd *pw = getpwuid(getuid());
            home = pw ? pw->pw_dir : "/root";
        }
        snprintf(path, sizeof(path), "%s/.Xauthority", home);
    }
    return parse_xauthority(path, display_num, cookies, max);
}

static int open_display_num(int num, X11Conn *conn, char *err, size_t errlen)
{
    char path[108];
    snprintf(path, sizeof(path), "/tmp/.X11-unix/X%d", num);

    Endpoint eps[2];
    int neps = 0;
    snprintf(eps[neps].path, sizeof(eps[neps].path), "%s", path);
    eps[neps].is_abstract = 0;
    neps++;
    snprintf(eps[neps].path, sizeof(eps[neps].path), "%s", path);
    eps[neps].is_abstract = 1;
    neps++;

    Cookie cookies[MAX_COOKIES];
    int ncookies = load_cookies(num, cookies, MAX_COOKIES);

    char last_err[256] = "找不到可连接的 X11 socket";
    int saw_auth_failure = 0;
    int attempts = ncookies + 1;

    for (int ci = 0; ci < attempts; ci++) {
        const uint8_t *auth = NULL;
        int auth_len = 0;
        if (ci < ncookies) {
            auth = cookies[ci].data;
            auth_len = cookies[ci].len;
        }
        for (int ei = 0; ei < neps; ei++) {
            int fd = -1;
            char e[256] = {0};
            if (connect_endpoint(&eps[ei], &fd, e, sizeof(e)) < 0) {
                snprintf(last_err, sizeof(last_err), "%s", e);
                continue;
            }
            X11Display dpy;
            memset(&dpy, 0, sizeof(dpy));
            snprintf(dpy.name, sizeof(dpy.name), ":%d", num);
            snprintf(dpy.socket_path, sizeof(dpy.socket_path), "%s", path);
            dpy.is_abstract = eps[ei].is_abstract;
            int auth_failed = 0;
            if (do_handshake(fd, auth, auth_len, &dpy, &auth_failed, e,
                             sizeof(e)) == 0) {
                set_socket_timeout(fd, 30);
                conn->fd = fd;
                conn->dpy = dpy;
                return 0;
            }
            if (auth_failed)
                saw_auth_failure = 1;
            snprintf(last_err, sizeof(last_err), "%s", e);
            close(fd);
        }
    }

    if (saw_auth_failure) {
        set_err(err, errlen,
                "检测到 :%d，但认证失败。请确认 XAUTHORITY 指向正确的 "
                "Xauthority 文件（当前: %s）",
                num, getenv("XAUTHORITY") ? getenv("XAUTHORITY") : "~/.Xauthority");
    } else {
        set_err(err, errlen, "%s", last_err);
    }
    return -1;
}

int x11_open(const char *name, X11Conn *conn, char *err, size_t errlen)
{
    memset(conn, 0, sizeof(*conn));
    conn->fd = -1;
    if (!name || !*name) {
        set_err(err, errlen, "显示名称为空");
        return -1;
    }
    const char *p = name;
    if (*p == ':')
        p++;
    else if (*p < '0' || *p > '9') {
        set_err(err, errlen, "无效的显示名称: %s（示例: :0）", name);
        return -1;
    }
    char *end = NULL;
    long num = strtol(p, &end, 10);
    if (end == p || num < 0 || num > 9999) {
        set_err(err, errlen, "无效的显示名称: %s（示例: :0）", name);
        return -1;
    }
    if (*end != '\0' && *end != '.') {
        set_err(err, errlen, "无效的显示名称: %s（示例: :0）", name);
        return -1;
    }
    return open_display_num((int)num, conn, err, errlen);
}

static int cmp_int(const void *a, const void *b)
{
    int x = *(const int *)a;
    int y = *(const int *)b;
    return (x > y) - (x < y);
}

static void add_candidate(int *nums, int *count, int num)
{
    if (num < 0 || num > 9999)
        return;
    for (int i = 0; i < *count; i++)
        if (nums[i] == num)
            return;
    if (*count < MAX_DISPLAY_CANDIDATES)
        nums[(*count)++] = num;
}

static void scan_socket_dir(int *nums, int *count)
{
    DIR *d = opendir("/tmp/.X11-unix");
    if (!d)
        return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] != 'X')
            continue;
        const char *p = de->d_name + 1;
        if (*p < '0' || *p > '9')
            continue;
        char *end = NULL;
        long n = strtol(p, &end, 10);
        if (end != p && *end == '\0')
            add_candidate(nums, count, (int)n);
    }
    closedir(d);
}

static void scan_proc_unix(int *nums, int *count)
{
    FILE *f = fopen("/proc/net/unix", "r");
    if (!f)
        return;
    char line[1024];
    while (fgets(line, sizeof(line), f)) {
        const char *mark = "@/tmp/.X11-unix/X";
        const char *p = strstr(line, mark);
        if (!p)
            continue;
        p += strlen(mark);
        if (*p < '0' || *p > '9')
            continue;
        char *end = NULL;
        long n = strtol(p, &end, 10);
        if (end != p)
            add_candidate(nums, count, (int)n);
    }
    fclose(f);
}

static void scan_lock_files(int *nums, int *count)
{
    glob_t g;
    memset(&g, 0, sizeof(g));
    if (glob("/tmp/.X*-lock", 0, NULL, &g) != 0)
        return;
    for (size_t i = 0; i < g.gl_pathc; i++) {
        const char *base = strrchr(g.gl_pathv[i], '/');
        base = base ? base + 1 : g.gl_pathv[i];
        if (base[0] != '.' || base[1] != 'X')
            continue;
        char *end = NULL;
        long n = strtol(base + 2, &end, 10);
        if (end != base + 2 && strcmp(end, "-lock") == 0)
            add_candidate(nums, count, (int)n);
    }
    globfree(&g);
}

int x11_discover(X11Display *out, int max, char *err, size_t errlen)
{
    int nums[MAX_DISPLAY_CANDIDATES];
    int count = 0;
    scan_socket_dir(nums, &count);
    scan_proc_unix(nums, &count);
    scan_lock_files(nums, &count);
    qsort(nums, (size_t)count, sizeof(nums[0]), cmp_int);

    if (count == 0) {
        set_err(err, errlen,
                "没有发现本机 X11 socket（/tmp/.X11-unix 或抽象 socket）");
        return 0;
    }

    int found = 0;
    char last_err[256] = {0};
    for (int i = 0; i < count && found < max; i++) {
        X11Conn conn;
        char e[256] = {0};
        if (open_display_num(nums[i], &conn, e, sizeof(e)) == 0) {
            out[found++] = conn.dpy;
            x11_close(&conn);
        } else {
            snprintf(last_err, sizeof(last_err), "%s", e);
        }
    }
    if (found == 0 && count > 0) {
        set_err(err, errlen,
                "发现 %d 个候选显示，但都无法连接。最后一个错误: %s", count,
                last_err[0] ? last_err : "未知错误");
    }
    return found;
}

int x11_capture(X11Conn *conn, X11Image *img, char *err, size_t errlen)
{
    if (!conn || conn->fd < 0) {
        set_err(err, errlen, "X11 连接未打开");
        return -1;
    }
    X11Display *d = &conn->dpy;
    if (d->width > 65535 || d->height > 65535) {
        set_err(err, errlen, "屏幕尺寸过大");
        return -1;
    }

    uint8_t req[20];
    memset(req, 0, sizeof(req));
    req[0] = 73; /* GetImage */
    req[1] = 2;  /* ZPixmap */
    put16(req + 2, 5);
    put32(req + 4, (uint32_t)d->root);
    put16(req + 8, 0);
    put16(req + 10, 0);
    put16(req + 12, (uint16_t)d->width);
    put16(req + 14, (uint16_t)d->height);
    put32(req + 16, 0xffffffffU);

    uint8_t hdr[32];
    uint8_t *extra = NULL;
    size_t data_len = 0;
    if (x11_request(conn, req, sizeof(req), hdr, &extra, &data_len) < 0) {
        set_err(err, errlen, "X11 GetImage 失败: %s", strerror(errno));
        return -1;
    }
    if (hdr[0] == 0) {
        set_err(err, errlen, "X11 GetImage 返回错误，错误码=%u", hdr[1]);
        free(extra);
        return -1;
    }

    size_t row_bytes = ((size_t)d->width * (size_t)d->bpp +
                        (size_t)d->scanline_pad - 1) /
                       (size_t)d->scanline_pad * (size_t)d->scanline_pad / 8;
    size_t expected = row_bytes * (size_t)d->height;
    if (data_len < expected) {
        free(extra);
        set_err(err, errlen,
                "X11 图像数据不足: 收到 %zu 字节, 至少需要 %zu 字节", data_len,
                expected);
        return -1;
    }

    size_t total = 32 + data_len;
    if (img->allocation_size < total) {
        uint8_t *p = realloc(img->allocation, total);
        if (!p) {
            free(extra);
            set_err(err, errlen, "内存不足（需要 %zu 字节）", total);
            return -1;
        }
        img->allocation = p;
        img->allocation_size = total;
    }
    img->pixels = img->allocation + 32;
    img->len = expected;
    if (extra && data_len > 0)
        memcpy(img->pixels, extra, data_len);
    free(extra);
    return 0;
}

int x11_send(X11Conn *conn, const void *buf, size_t len)
{
    if (!conn || conn->fd < 0)
        return -1;
    return write_all(conn->fd, buf, len);
}

int x11_request(X11Conn *conn, const void *req, size_t req_len, uint8_t reply_hdr[32],
                uint8_t **extra, size_t *extra_len)
{
    if (extra)
        *extra = NULL;
    if (extra_len)
        *extra_len = 0;
    if (!conn || conn->fd < 0 || !reply_hdr)
        return -1;
    if (write_all(conn->fd, req, req_len) < 0)
        return -1;
    for (;;) {
        if (read_all(conn->fd, reply_hdr, 32) < 0)
            return -1;
        if (reply_hdr[0] == 0)
            return 0;
        if (reply_hdr[0] != 1)
            continue;
        uint32_t units = get32(reply_hdr + 4);
        size_t body = (size_t)units * 4;
        if (body > 64u * 1024u * 1024u) {
            errno = EMSGSIZE;
            return -1;
        }
        if (body == 0)
            return 0;
        uint8_t *buf = (uint8_t *)malloc(body);
        if (!buf)
            return -1;
        if (read_all(conn->fd, buf, body) < 0) {
            free(buf);
            return -1;
        }
        if (extra)
            *extra = buf;
        else
            free(buf);
        if (extra_len)
            *extra_len = body;
        return 0;
    }
}

void x11_image_cleanup(X11Image *img)
{
    if (!img)
        return;
    free(img->allocation);
    memset(img, 0, sizeof(*img));
}

void x11_close(X11Conn *conn)
{
    if (!conn)
        return;
    if (conn->fd >= 0)
        close(conn->fd);
    conn->fd = -1;
}
