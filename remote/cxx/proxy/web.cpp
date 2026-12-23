#include "web.hpp"

#include <array>
#include <cctype>
#include <cstring>
#include <fstream>
#include <iostream>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <vector>

#include "mbedtls/base64.h"
#include "mbedtls/ctr_drbg.h"
#include "mbedtls/ecp.h"
#include "mbedtls/entropy.h"
#include "mbedtls/error.h"
#include "mbedtls/oid.h"
#include "mbedtls/pk.h"
#include "mbedtls/asn1.h"
#include "mbedtls/sha1.h"
#include "mbedtls/sha256.h"
#include "mbedtls/ssl.h"
#include "mbedtls/x509_crt.h"

#ifdef _WIN32
#include <direct.h>
#include <winsock2.h>
#include <windows.h>
#else
#include <errno.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#include "mbedtls/net_sockets.h"

namespace lrd {
namespace {
constexpr char kWsGuid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

std::string home_dir() {
#ifdef _WIN32
    const char* h = std::getenv("USERPROFILE");
#else
    const char* h = std::getenv("HOME");
#endif
    return h ? h : ".";
}

bool mkdir_one(const std::string& path) {
#ifdef _WIN32
    return _mkdir(path.c_str()) == 0 || errno == EEXIST;
#else
    return mkdir(path.c_str(), 0700) == 0 || errno == EEXIST;
#endif
}

void mkdir_p(const std::string& path) {
    std::string cur;
    for (size_t i = 0; i < path.size(); i++) {
        cur.push_back(path[i]);
        if (path[i] == '/' || path[i] == '\\') mkdir_one(cur);
    }
    mkdir_one(path);
}

std::string content_type(const std::string& path) {
    auto dot = path.rfind('.');
    std::string ext = dot == std::string::npos ? "" : path.substr(dot);
    if (ext == ".html") return "text/html; charset=utf-8";
    if (ext == ".js") return "application/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".ico") return "image/x-icon";
    return "application/octet-stream";
}

struct TlsShared {
    mbedtls_entropy_context entropy;
    mbedtls_ctr_drbg_context drbg;
    mbedtls_ssl_config conf;
    mbedtls_x509_crt cert;
    mbedtls_pk_context key;
    std::mutex rng_mu;
    bool ready = false;
    TlsShared() {
        mbedtls_entropy_init(&entropy);
        mbedtls_ctr_drbg_init(&drbg);
        mbedtls_ssl_config_init(&conf);
        mbedtls_x509_crt_init(&cert);
        mbedtls_pk_init(&key);
    }
    ~TlsShared() {
        mbedtls_ssl_config_free(&conf);
        mbedtls_x509_crt_free(&cert);
        mbedtls_pk_free(&key);
        mbedtls_ctr_drbg_free(&drbg);
        mbedtls_entropy_free(&entropy);
    }
    int rng(unsigned char* out, size_t len) {
        std::lock_guard<std::mutex> lock(rng_mu);
        return mbedtls_ctr_drbg_random(&drbg, out, len);
    }
};

int rng_cb(void* p, unsigned char* out, size_t len) { return static_cast<TlsShared*>(p)->rng(out, len); }

struct Io {
    NativeFd fd = bad_fd();
    mbedtls_ssl_context* ssl = nullptr;
    std::mutex mu;
    bool dead = false;
};

int bio_send(void* ctx, const unsigned char* buf, size_t len) {
    auto* io = static_cast<Io*>(ctx);
#ifdef _WIN32
    int n = send((SOCKET)io->fd, (const char*)buf, (int)len, 0);
    if (n < 0 && WSAGetLastError() == WSAEWOULDBLOCK) return MBEDTLS_ERR_SSL_WANT_WRITE;
#else
    ssize_t n = send(io->fd, buf, len, MSG_NOSIGNAL);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return MBEDTLS_ERR_SSL_WANT_WRITE;
#endif
    if (n <= 0) return MBEDTLS_ERR_NET_SEND_FAILED;
    return (int)n;
}

int bio_recv(void* ctx, unsigned char* buf, size_t len) {
    auto* io = static_cast<Io*>(ctx);
#ifdef _WIN32
    int n = recv((SOCKET)io->fd, (char*)buf, (int)len, 0);
    if (n < 0 && WSAGetLastError() == WSAEWOULDBLOCK) return MBEDTLS_ERR_SSL_WANT_READ;
#else
    ssize_t n = recv(io->fd, buf, len, 0);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return MBEDTLS_ERR_SSL_WANT_READ;
#endif
    if (n == 0) return MBEDTLS_ERR_NET_CONN_RESET;
    if (n < 0) return MBEDTLS_ERR_NET_RECV_FAILED;
    return (int)n;
}

class WsPipe : public Pipe {
public:
    explicit WsPipe(std::shared_ptr<Io> io) : io_(std::move(io)) { web = true; }
    int read(uint8_t* buf, int n) override {
        while (pending_.empty()) {
            int op = 0;
            std::vector<uint8_t> payload;
            if (!recv_frame(op, payload)) return 0;
            if (op == 0x2) pending_ = std::move(payload);
            else if (op == 0x8) return 0;
        }
        int take = n < (int)pending_.size() ? n : (int)pending_.size();
        std::memcpy(buf, pending_.data(), (size_t)take);
        pending_.erase(pending_.begin(), pending_.begin() + take);
        return take;
    }
    bool write_all(const uint8_t* buf, size_t n) override { return send_frame(0x2, buf, n); }
    bool send_text(const std::string& text) override {
        return send_frame(0x1, reinterpret_cast<const uint8_t*>(text.data()), text.size());
    }
    int recv_text(std::string& out) override {
        for (;;) {
            int op = 0;
            std::vector<uint8_t> payload;
            if (!recv_frame(op, payload)) return 0;
            if (op == 0x1) {
                out.assign(payload.begin(), payload.end());
                return 1;
            }
            if (op == 0x8) return 0;
            if (op == 0x2) {
                // Binary before pairing is unexpected; keep it so the relay can still see it.
                pending_.insert(pending_.end(), payload.begin(), payload.end());
            }
        }
    }
    void shutdown() override {
        send_frame(0x8, reinterpret_cast<const uint8_t*>("\x03\xe8"), 2);
        io_->dead = true;
#ifdef _WIN32
        ::shutdown((SOCKET)io_->fd, SD_BOTH);
        closesocket((SOCKET)io_->fd);
#else
        ::shutdown(io_->fd, SHUT_RDWR);
        ::close(io_->fd);
#endif
        io_->fd = bad_fd();
    }
    NativeFd poll_fd() const override { return io_->fd; }

private:
    bool raw_read(uint8_t* buf, size_t n) {
        size_t off = 0;
        while (off < n) {
            int got = 0;
            if (io_->ssl) {
                std::lock_guard<std::mutex> lock(io_->mu);
                got = mbedtls_ssl_read(io_->ssl, buf + off, n - off);
                if (got == MBEDTLS_ERR_SSL_WANT_READ || got == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
            } else {
#ifdef _WIN32
                got = recv((SOCKET)io_->fd, (char*)buf + off, (int)(n - off), 0);
#else
                got = (int)recv(io_->fd, buf + off, n - off, 0);
#endif
            }
            if (got <= 0) return false;
            off += (size_t)got;
        }
        return true;
    }
    bool raw_write(const uint8_t* buf, size_t n) {
        size_t off = 0;
        while (off < n) {
            int sent = 0;
            if (io_->ssl) {
                std::lock_guard<std::mutex> lock(io_->mu);
                sent = mbedtls_ssl_write(io_->ssl, buf + off, n - off);
                if (sent == MBEDTLS_ERR_SSL_WANT_READ || sent == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
            } else {
#ifdef _WIN32
                sent = send((SOCKET)io_->fd, (const char*)buf + off, (int)(n - off), 0);
#else
                sent = (int)send(io_->fd, buf + off, n - off, MSG_NOSIGNAL);
#endif
            }
            if (sent <= 0) return false;
            off += (size_t)sent;
        }
        return true;
    }
    bool send_frame(int opcode, const uint8_t* payload, size_t len) {
        // Ping replies (read thread) and relayed video (write thread) can arrive at once; two
        // interleaved frames would corrupt the WebSocket stream.
        std::lock_guard<std::mutex> lock(write_mu_);
        uint8_t hdr[14];
        hdr[0] = (uint8_t)(0x80 | opcode);
        size_t hlen = 2;
        if (len < 126) hdr[1] = (uint8_t)len;
        else if (len < 65536) {
            hdr[1] = 126;
            hdr[2] = (uint8_t)(len >> 8);
            hdr[3] = (uint8_t)len;
            hlen = 4;
        } else {
            hdr[1] = 127;
            for (int i = 0; i < 8; i++) hdr[2 + i] = (uint8_t)(len >> (56 - 8 * i));
            hlen = 10;
        }
        return raw_write(hdr, hlen) && (len == 0 || raw_write(payload, len));
    }
    bool recv_frame(int& opcode, std::vector<uint8_t>& payload) {
        uint8_t h[2];
        if (!raw_read(h, 2)) return false;
        int op = h[0] & 0x0f;
        bool masked = (h[1] & 0x80) != 0;
        uint64_t len = h[1] & 0x7f;
        if (len == 126) {
            uint8_t b[2];
            if (!raw_read(b, 2)) return false;
            len = ((uint64_t)b[0] << 8) | b[1];
        } else if (len == 127) {
            uint8_t b[8];
            if (!raw_read(b, 8)) return false;
            len = 0;
            for (int i = 0; i < 8; i++) len = (len << 8) | b[i];
        }
        if (len > 16u * 1024u * 1024u) return false;
        uint8_t mask[4] = {};
        if (masked && !raw_read(mask, 4)) return false;
        payload.resize((size_t)len);
        if (len && !raw_read(payload.data(), (size_t)len)) return false;
        if (masked)
            for (size_t i = 0; i < payload.size(); i++) payload[i] = (uint8_t)(payload[i] ^ mask[i & 3]);
        if (op == 0x9) {
            send_frame(0xA, payload.data(), payload.size());
            return recv_frame(opcode, payload);
        }
        if (op == 0xA) return recv_frame(opcode, payload);
        opcode = op;
        return true;
    }
    std::shared_ptr<Io> io_;
    std::vector<uint8_t> pending_;
    std::mutex write_mu_;
};

std::string sha1_b64(const std::string& key) {
    std::string material = key + kWsGuid;
    unsigned char dig[20];
    mbedtls_sha1(reinterpret_cast<const unsigned char*>(material.data()), material.size(), dig);
    unsigned char out[64];
    size_t olen = 0;
    mbedtls_base64_encode(out, sizeof(out), &olen, dig, sizeof(dig));
    return std::string(reinterpret_cast<char*>(out), olen);
}

bool write_http(Io& io, int status, const std::string& extra, const uint8_t* body, size_t n, const std::string& type) {
    std::ostringstream oss;
    const char* reason = " OK";
    if (status == 101) reason = " Switching Protocols";
    else if (status == 302) reason = " Found";
    else if (status == 400) reason = " Bad Request";
    else if (status == 404) reason = " Not Found";
    oss << "HTTP/1.1 " << status << reason
        << "\r\n" << extra;
    if (status != 101) {
        oss << "Content-Type: " << type << "\r\nContent-Length: " << n
            << "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    }
    std::string head = oss.str();
    WsPipe dummy(std::shared_ptr<Io>(&io, [](Io*) {}));
    (void)dummy;
    auto write = [&](const uint8_t* p, size_t len) {
        if (io.ssl) {
            size_t off = 0;
            while (off < len) {
                std::lock_guard<std::mutex> lock(io.mu);
                int s = mbedtls_ssl_write(io.ssl, p + off, len - off);
                if (s == MBEDTLS_ERR_SSL_WANT_READ || s == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
                if (s <= 0) return false;
                off += (size_t)s;
            }
            return true;
        }
#ifdef _WIN32
        size_t off = 0;
        while (off < len) {
            int s = send((SOCKET)io.fd, (const char*)p + off, (int)(len - off), 0);
            if (s <= 0) return false;
            off += (size_t)s;
        }
#else
        size_t off = 0;
        while (off < len) {
            ssize_t s = send(io.fd, p + off, len - off, MSG_NOSIGNAL);
            if (s < 0 && errno == EINTR) continue;
            if (s <= 0) return false;
            off += (size_t)s;
        }
#endif
        return true;
    };
    if (!write(reinterpret_cast<const uint8_t*>(head.data()), head.size())) return false;
    if (n && status != 101) return write(body, n);
    return true;
}

std::string read_http_head(Io& io) {
    std::string acc;
    while (acc.size() < 65536 && acc.find("\r\n\r\n") == std::string::npos) {
        uint8_t b;
        int got = 0;
        if (io.ssl) {
            std::lock_guard<std::mutex> lock(io.mu);
            got = mbedtls_ssl_read(io.ssl, &b, 1);
            if (got == MBEDTLS_ERR_SSL_WANT_READ || got == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
        } else {
#ifdef _WIN32
            got = recv((SOCKET)io.fd, (char*)&b, 1, 0);
#else
            got = (int)recv(io.fd, &b, 1, 0);
#endif
        }
        if (got <= 0) break;
        acc.push_back((char)b);
    }
    return acc;
}

std::string header_value(const std::string& head, const std::string& name) {
    std::string low = head;
    for (char& c : low) c = (char)std::tolower((unsigned char)c);
    std::string key = name;
    for (char& c : key) c = (char)std::tolower((unsigned char)c);
    auto at = low.find("\r\n" + key + ":");
    if (at == std::string::npos) {
        if (low.rfind(key + ":", 0) != 0) return {};
        at = 0;
    } else at += 2;
    auto colon = head.find(':', at);
    if (colon == std::string::npos) return {};
    auto end = head.find("\r\n", colon);
    std::string v = head.substr(colon + 1, end - colon - 1);
    size_t a = 0;
    while (a < v.size() && v[a] == ' ') a++;
    return v.substr(a);
}

bool safe_file(const std::string& root, const std::string& rel, std::string& out) {
    std::string path;
    std::string cur;
    auto flush = [&](const std::string& part) {
        if (part.empty() || part == ".") return true;
        if (part == "..") return false;
        if (!path.empty()) path += "/";
        path += part;
        return true;
    };
    for (char c : rel) {
        if (c == '/' || c == '\\') {
            if (!flush(cur)) return false;
            cur.clear();
        } else cur.push_back(c);
    }
    if (!flush(cur)) return false;
    if (path.empty()) path = "index.html";
    out = root;
    if (!out.empty() && out.back() != '/') out += "/";
    out += path;
    return true;
}

}  // namespace

std::string normalize_base_path(const std::string& value) {
    std::string text = value;
    while (!text.empty() && std::isspace((unsigned char)text.front())) text.erase(text.begin());
    while (!text.empty() && std::isspace((unsigned char)text.back())) text.pop_back();
    if (text.empty() || text == "/") return "";
    if (text[0] != '/') text = "/" + text;
    std::string out;
    std::string cur;
    auto flush = [&]() {
        if (cur.empty()) return;
        if (cur == "." || cur == "..") throw std::runtime_error("base path must not contain '.' or '..' segments");
        out += "/" + cur;
        cur.clear();
    };
    for (char c : text) {
        if (c == '/') flush();
        else cur.push_back(c);
    }
    flush();
    return out;
}

bool ensure_certificate(const std::string& directory, std::string& cert_path, std::string& key_path, std::string& err) {
    auto ips = local_ipv4();
    std::string tag_src;
    for (size_t i = 0; i < ips.size(); i++) {
        if (i) tag_src += ",";
        tag_src += ips[i];
    }
    unsigned char dig[32];
    // Short stable tag from the address set. SHA-256 is already linked.
    mbedtls_sha256(reinterpret_cast<const unsigned char*>(tag_src.data()), tag_src.size(), dig, 0);
    static const char* hexd = "0123456789abcdef";
    std::string tag;
    for (int i = 0; i < 5; i++) {
        tag.push_back(hexd[dig[i] >> 4]);
        tag.push_back(hexd[dig[i] & 0xf]);
    }
    mkdir_p(directory);
    cert_path = directory + "/web-" + tag + ".crt";
    key_path = directory + "/web-" + tag + ".key";
    std::ifstream existing(cert_path, std::ios::binary);
    std::ifstream existing_key(key_path, std::ios::binary);
    if (existing && existing_key) return true;

    TlsShared rng;
    const char* pers = "lrd-cert";
    if (mbedtls_ctr_drbg_seed(&rng.drbg, mbedtls_entropy_func, &rng.entropy, (const unsigned char*)pers, 8) != 0) {
        err = "rng seed failed";
        return false;
    }
    if (mbedtls_pk_setup(&rng.key, mbedtls_pk_info_from_type(MBEDTLS_PK_ECKEY)) != 0 ||
        mbedtls_ecp_gen_key(MBEDTLS_ECP_DP_SECP256R1, mbedtls_pk_ec(rng.key), rng_cb, &rng) != 0) {
        err = "key generation failed";
        return false;
    }
    mbedtls_x509write_cert crt;
    mbedtls_x509write_crt_init(&crt);
    unsigned char serial[16] = {1};
    rng.rng(serial, sizeof(serial));
    serial[0] &= 0x7f;
    if (serial[0] == 0) serial[0] = 1;
    std::string cn = "CN=" + hostname() + "-lrd";
    mbedtls_x509write_crt_set_version(&crt, MBEDTLS_X509_CRT_VERSION_3);
    mbedtls_x509write_crt_set_md_alg(&crt, MBEDTLS_MD_SHA256);
    mbedtls_x509write_crt_set_subject_key(&crt, &rng.key);
    mbedtls_x509write_crt_set_issuer_key(&crt, &rng.key);
    mbedtls_x509write_crt_set_subject_name(&crt, cn.c_str());
    mbedtls_x509write_crt_set_issuer_name(&crt, cn.c_str());
    mbedtls_x509write_crt_set_validity(&crt, "20260101000000", "20351231235959");
    mbedtls_x509write_crt_set_serial_raw(&crt, serial, sizeof(serial));
    mbedtls_x509write_crt_set_basic_constraints(&crt, 0, -1);
    mbedtls_x509write_crt_set_key_usage(&crt, MBEDTLS_X509_KU_DIGITAL_SIGNATURE | MBEDTLS_X509_KU_KEY_ENCIPHERMENT);
    mbedtls_asn1_sequence eku;
    std::memset(&eku, 0, sizeof(eku));
    eku.buf.tag = MBEDTLS_ASN1_OID;
    eku.buf.p = (unsigned char*)MBEDTLS_OID_SERVER_AUTH;
    eku.buf.len = sizeof(MBEDTLS_OID_SERVER_AUTH) - 1;
    mbedtls_x509write_crt_set_ext_key_usage(&crt, &eku);

    std::vector<std::string> dns = {"localhost", hostname()};
    std::vector<std::array<unsigned char, 4>> ipb;
    for (const auto& ip : ips) {
        unsigned a, b, c, d;
        if (std::sscanf(ip.c_str(), "%u.%u.%u.%u", &a, &b, &c, &d) == 4)
            ipb.push_back({(unsigned char)a, (unsigned char)b, (unsigned char)c, (unsigned char)d});
    }
    std::vector<mbedtls_x509_san_list> sans(dns.size() + ipb.size());
    std::memset(sans.data(), 0, sans.size() * sizeof(mbedtls_x509_san_list));
    for (size_t i = 0; i < dns.size(); i++) {
        sans[i].node.type = MBEDTLS_X509_SAN_DNS_NAME;
        sans[i].node.san.unstructured_name.p = (unsigned char*)dns[i].data();
        sans[i].node.san.unstructured_name.len = dns[i].size();
        sans[i].next = (i + 1 < sans.size()) ? &sans[i + 1] : nullptr;
    }
    for (size_t i = 0; i < ipb.size(); i++) {
        size_t at = dns.size() + i;
        sans[at].node.type = MBEDTLS_X509_SAN_IP_ADDRESS;
        sans[at].node.san.unstructured_name.p = ipb[i].data();
        sans[at].node.san.unstructured_name.len = 4;
        sans[at].next = (at + 1 < sans.size()) ? &sans[at + 1] : nullptr;
    }
    if (!sans.empty()) mbedtls_x509write_crt_set_subject_alternative_name(&crt, sans.data());

    std::vector<unsigned char> pem(16 * 1024);
    if (mbedtls_x509write_crt_pem(&crt, pem.data(), pem.size(), rng_cb, &rng) != 0) {
        err = "certificate encode failed";
        mbedtls_x509write_crt_free(&crt);
        return false;
    }
    std::vector<unsigned char> keypem(16 * 1024);
    if (mbedtls_pk_write_key_pem(&rng.key, keypem.data(), keypem.size()) != 0) {
        err = "key encode failed";
        mbedtls_x509write_crt_free(&crt);
        return false;
    }
    {
        std::ofstream out(cert_path, std::ios::binary);
        out << pem.data();
        std::ofstream kout(key_path, std::ios::binary);
        kout << keypem.data();
    }
#ifndef _WIN32
    chmod(key_path.c_str(), 0600);
#endif
    mbedtls_x509write_crt_free(&crt);
    return true;
}

struct WebFront::Impl {
    Proxy* proxy = nullptr;
    WebOptions opt;
    std::function<std::string(const std::string&)> notice;
    std::shared_ptr<TlsShared> tls;
    TcpPipe listener;
    TcpPipe plain;
    std::atomic<bool> run{true};
    std::thread thread;
    std::thread plain_thread;
};

static void serve_conn(Proxy* proxy, const WebOptions& opt, std::function<std::string(const std::string&)> notice,
                       std::shared_ptr<TlsShared> tls, TcpPipe sock, std::string host) {
    auto io = std::make_shared<Io>();
    io->fd = sock.release();
    mbedtls_ssl_context ssl;
    bool use_tls = (bool)tls;
    if (use_tls) {
        mbedtls_ssl_init(&ssl);
        if (mbedtls_ssl_setup(&ssl, &tls->conf) != 0) return;
        mbedtls_ssl_set_bio(&ssl, io.get(), bio_send, bio_recv, nullptr);
        io->ssl = &ssl;
        int rc = 0;
        while ((rc = mbedtls_ssl_handshake(&ssl)) != 0) {
            if (rc == MBEDTLS_ERR_SSL_WANT_READ || rc == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
            mbedtls_ssl_free(&ssl);
            use_tls = false;
            break;
        }
        if (!io->ssl) {
#ifdef _WIN32
            closesocket((SOCKET)io->fd);
#else
            ::close(io->fd);
#endif
            return;
        }
    }
    std::string head = read_http_head(*io);
    auto line_end = head.find("\r\n");
    std::string req = line_end == std::string::npos ? head : head.substr(0, line_end);
    std::string method, url;
    {
        std::istringstream ls(req);
        ls >> method >> url;
    }
    auto q = url.find('?');
    std::string path = q == std::string::npos ? url : url.substr(0, q);
    std::string query = q == std::string::npos ? "" : url.substr(q);
    if (notice) {
        std::string page = notice(host);
        write_http(*io, 200, "", reinterpret_cast<const uint8_t*>(page.data()), page.size(), "text/html; charset=utf-8");
        if (use_tls) mbedtls_ssl_free(&ssl);
        return;
    }
    std::string mount = opt.base_path;
    if (!mount.empty() && path == mount) {
        std::string loc = "Location: " + mount + "/" + query + "\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n";
        write_http(*io, 302, loc, nullptr, 0, "text/plain");
        if (use_tls) mbedtls_ssl_free(&ssl);
        return;
    }
    if (!mount.empty() && path.rfind(mount + "/", 0) == 0) path = path.substr(mount.size());
    if (path.empty()) path = "/";
    if (path == "/session-info" || path == "/api/session") {
        std::string json = proxy->session_info_json();
        write_http(*io, 200, "", reinterpret_cast<const uint8_t*>(json.data()), json.size(),
                   "application/json; charset=utf-8");
    } else if (path == "/healthz") {
        const char* ok = "ok\n";
        write_http(*io, 200, "", reinterpret_cast<const uint8_t*>(ok), 3, "text/plain; charset=utf-8");
    } else if (path == "/ws") {
        std::string key = header_value(head, "Sec-WebSocket-Key");
        std::string upgrade = header_value(head, "Upgrade");
        for (char& c : upgrade) c = (char)std::tolower((unsigned char)c);
        if (key.empty() || upgrade != "websocket") {
            const char* msg = "expected a websocket upgrade\n";
            write_http(*io, 400, "", (const uint8_t*)msg, std::strlen(msg), "text/plain; charset=utf-8");
        } else {
            std::string accept = sha1_b64(key);
            std::string extra = "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
            write_http(*io, 101, extra, nullptr, 0, "");
            WsPipe ws(io);
            int port = 0;
            proxy->serve_web_client(ws, Peer{host, port});
        }
    } else {
        std::string full;
        std::string rel = path == "/" ? "index.html" : path.substr(path[0] == '/' ? 1 : 0);
        if (!safe_file(opt.web_root, rel, full)) {
            const char* msg = "not found\n";
            write_http(*io, 404, "", (const uint8_t*)msg, 10, "text/plain; charset=utf-8");
        } else {
            std::ifstream in(full, std::ios::binary);
            if (!in) {
                const char* msg = "not found\n";
                write_http(*io, 404, "", (const uint8_t*)msg, 10, "text/plain; charset=utf-8");
            } else {
                std::vector<uint8_t> body((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
                write_http(*io, 200, "", body.data(), body.size(), content_type(full));
            }
        }
    }
    if (use_tls && io->ssl) mbedtls_ssl_free(&ssl);
    if (io->fd != bad_fd()) {
#ifdef _WIN32
        closesocket((SOCKET)io->fd);
#else
        ::close(io->fd);
#endif
        io->fd = bad_fd();
    }
}

WebFront::WebFront(Proxy& proxy, WebOptions opt, std::function<std::string(const std::string&)> notice)
    : impl_(std::make_unique<Impl>()) {
    impl_->proxy = &proxy;
    impl_->opt = std::move(opt);
    impl_->notice = std::move(notice);
}

WebFront::~WebFront() { stop(); }

void WebFront::start() {
    if (impl_->opt.https) {
        std::string cert, key, err;
        std::string dir = impl_->opt.cert_dir.empty() ? home_dir() + "/.config/lrd" : impl_->opt.cert_dir;
        if (!ensure_certificate(dir, cert, key, err)) throw std::runtime_error(err);
        auto tls = std::make_shared<TlsShared>();
        const char* pers = "lrd-web";
        if (mbedtls_ctr_drbg_seed(&tls->drbg, mbedtls_entropy_func, &tls->entropy, (const unsigned char*)pers, 7) != 0)
            throw std::runtime_error("rng seed failed");
        if (mbedtls_x509_crt_parse_file(&tls->cert, cert.c_str()) != 0) throw std::runtime_error("cannot read " + cert);
        if (mbedtls_pk_parse_keyfile(&tls->key, key.c_str(), nullptr, rng_cb, tls.get()) != 0)
            throw std::runtime_error("cannot read " + key);
        if (mbedtls_ssl_config_defaults(&tls->conf, MBEDTLS_SSL_IS_SERVER, MBEDTLS_SSL_TRANSPORT_STREAM,
                                        MBEDTLS_SSL_PRESET_DEFAULT) != 0)
            throw std::runtime_error("ssl config failed");
        mbedtls_ssl_conf_rng(&tls->conf, rng_cb, tls.get());
        mbedtls_ssl_conf_ca_chain(&tls->conf, tls->cert.next, nullptr);
        if (mbedtls_ssl_conf_own_cert(&tls->conf, &tls->cert, &tls->key) != 0)
            throw std::runtime_error("ssl cert failed");
        tls->ready = true;
        impl_->tls = tls;
    }
    std::string err;
    impl_->listener = TcpPipe::listen_on(impl_->opt.bind_addr, impl_->opt.port, 128, err);
    if (!impl_->listener.valid()) throw std::runtime_error(err.empty() ? "listen failed" : err);
    impl_->thread = std::thread([this] {
        while (impl_->run) {
            std::string host;
            int port = 0;
            TcpPipe sock = impl_->listener.accept(host, port);
            if (!sock.valid()) {
                if (!impl_->run) break;
                continue;
            }
            std::thread(serve_conn, impl_->proxy, impl_->opt, impl_->notice, impl_->tls, std::move(sock), host).detach();
        }
    });
}

void WebFront::stop() {
    if (!impl_) return;
    impl_->run = false;
    impl_->listener.shutdown();
    impl_->plain.shutdown();
    if (impl_->thread.joinable()) impl_->thread.join();
    if (impl_->plain_thread.joinable()) impl_->plain_thread.join();
}

}  // namespace lrd
