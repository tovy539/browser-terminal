#include "proxy.hpp"
#include "web.hpp"

#include <iostream>
#include <string>

namespace lrd {
namespace {

std::string notice_page(const std::string& host, int https_port, const std::string& mount) {
    std::string url = "https://" + host + ":" + std::to_string(https_port) + mount + "/";
    return "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>请改用 https 打开</title>"
           "<style>body{margin:0;background:#191b1f;color:#ececec;font:15px/1.7 sans-serif}"
           ".box{max-width:720px;margin:8vh auto;padding:26px 30px;background:#23262d;border-radius:12px}"
           "a{display:inline-block;margin:14px 0;padding:11px 22px;background:#3a5482;color:#fff;text-decoration:none;"
           "border-radius:8px}</style></head><body><div class=\"box\"><h1>需要用 https 打开这个页面</h1>"
           "<p>浏览器只在安全上下文里提供 WebCodecs，http 下无法解码画面。</p><p><a href=\"" +
           url + "\">前往 " + url + "</a></p><p>证书是现场自签的，选择高级并继续访问即可。</p></div></body></html>";
}

void usage() {
    std::cerr
        << "remote-relay — session relay between a browser viewer and one remote agent\n"
        << "  --target HOST:PORT  agent LRDP TCP endpoint; enables direct session mode\n"
        << "  --bind ADDR         listen address (default 0.0.0.0)\n"
        << "  --port N            legacy LRPX registration port (default 7900, ignored with --target)\n"
        << "  --http-port N       browser port (default 7901)\n"
        << "  --http-bind ADDR    browser listen address\n"
        << "  --plain-port N      http port that points at https (default 7902)\n"
        << "  --base-path PATH    prefix kept by a reverse proxy, e.g. /svc/remote\n"
        << "  --no-https          serve the page over plain http\n"
        << "  --no-http           do not start the browser front end\n"
        << "  --cert-dir DIR      self-signed certificate directory\n"
        << "  --web-root DIR      directory of index.html / app.js\n"
        << "  --list              legacy mode: print registered agents and exit\n"
        << "  -v                  verbose relay logs\n";
}

}  // namespace

int run_proxy(int argc, char** argv) {
    std::string bind_addr = "0.0.0.0";
    int port = 7900;
    int http_port = 7901;
    std::string http_bind;
    int plain_port = 7902;
    std::string base;
    bool https = true;
    bool no_http = false;
    bool list = false;
    bool verbose = false;
    std::string cert_dir;
    std::string target_host;
    int target_port = 0;
    std::string web_root =
#ifdef LRD_HAVE_BUILD_CONFIG
#include "lrd_build_config.h"
        LRD_WEB_ROOT;
#else
        "web";
#endif
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        auto need = [&](const char* name) -> const char* {
            if (i + 1 >= argc) {
                std::cerr << name << " needs a value\n";
                return nullptr;
            }
            return argv[++i];
        };
        if (a == "-h" || a == "--help") {
            usage();
            return 0;
        } else if (a == "--bind") {
            auto* v = need("--bind");
            if (!v) return 2;
            bind_addr = v;
        } else if (a == "--port") {
            auto* v = need("--port");
            if (!v) return 2;
            port = std::stoi(v);
        } else if (a == "--target" || a == "--agent") {
            auto* v = need("--target");
            if (!v) return 2;
            std::string text = v;
            if (text.rfind("tcp://", 0) == 0) text = text.substr(6);
            if (!parse_host_port(text, 5900, target_host, target_port)) {
                std::cerr << "bad --target (expected HOST:PORT)\n";
                return 2;
            }
        } else if (a == "--http-port") {
            auto* v = need("--http-port");
            if (!v) return 2;
            http_port = std::stoi(v);
        } else if (a == "--http-bind") {
            auto* v = need("--http-bind");
            if (!v) return 2;
            http_bind = v;
        } else if (a == "--plain-port") {
            auto* v = need("--plain-port");
            if (!v) return 2;
            plain_port = std::stoi(v);
        } else if (a == "--base-path" || a == "--prefix") {
            auto* v = need("--base-path");
            if (!v) return 2;
            try {
                base = normalize_base_path(v);
            } catch (const std::exception& ex) {
                std::cerr << ex.what() << "\n";
                return 2;
            }
        } else if (a == "--cert-dir") {
            auto* v = need("--cert-dir");
            if (!v) return 2;
            cert_dir = v;
        } else if (a == "--web-root") {
            auto* v = need("--web-root");
            if (!v) return 2;
            web_root = v;
        } else if (a == "--no-https") https = false;
        else if (a == "--no-http") no_http = true;
        else if (a == "--list") list = true;
        else if (a == "-v" || a == "--verbose") verbose = true;
        else {
            std::cerr << "unknown argument: " << a << "\n";
            usage();
            return 2;
        }
    }
    if (!net_init()) return 1;
    ignore_sigpipe();
    if (!target_host.empty() && list) {
        std::cerr << "--list is not available in direct session mode\n";
        return 2;
    }
    if (list) {
        TcpPipe sock;
        if (!sock.connect_to("127.0.0.1", port, 5000) || !send_frame(sock, kProxyMagic, P_HELLO_CLIENT, nullptr, 0)) {
            std::cerr << "cannot reach proxy on 127.0.0.1:" << port << "\n";
            return 1;
        }
        Wire reply;
        std::string err;
        if (!recv_frame(sock, kProxyMagic, reply, err) || reply.type != P_SERVER_LIST) {
            std::cerr << "unexpected reply from proxy\n";
            return 1;
        }
        std::vector<ServerInfo> servers;
        parse_server_list(reply.payload.data(), reply.payload.size(), servers);
        if (servers.empty()) std::cout << "no lrd_server is connected to this proxy\n";
        for (const auto& e : servers) {
            std::cout << "  [" << e.id << "] " << e.name << "  (" << e.addr << ") " << e.desc;
            if (e.clients) std::cout << "  [" << e.clients << " watching]";
            std::cout << "\n";
        }
        return 0;
    }

    Proxy proxy(bind_addr, port, verbose, target_host, target_port);
    std::unique_ptr<WebFront> web;
    std::unique_ptr<WebFront> plain;
    if (!no_http) {
        WebOptions opt;
        opt.bind_addr = http_bind.empty() ? bind_addr : http_bind;
        opt.port = http_port;
        opt.https = https;
        opt.cert_dir = cert_dir;
        opt.base_path = base;
        opt.web_root = web_root;
        try {
            web = std::make_unique<WebFront>(proxy, opt);
            web->start();
            std::string scheme = https ? "https" : "http";
            auto hosts = local_ipv4();
            bool printed = false;
            for (const auto& host : hosts) {
                if (host.rfind("127.", 0) == 0 && hosts.size() > 1) continue;
                proxy.logger().log("browser client on " + scheme + "://" + host + ":" + std::to_string(http_port) +
                                   base + "/");
                printed = true;
            }
            if (!printed) proxy.logger().log("browser client on " + scheme + "://127.0.0.1:" + std::to_string(http_port) +
                                             base + "/");
            if (https) {
                WebOptions note = opt;
                note.port = plain_port;
                note.https = false;
                try {
                    plain = std::make_unique<WebFront>(
                        proxy, note, [http_port, base](const std::string& host) { return notice_page(host, http_port, base); });
                    plain->start();
                    proxy.logger().log("plain http on port " + std::to_string(plain_port) + " explains the https requirement");
                } catch (const std::exception& ex) {
                    std::cerr << "plain-http hint port " << plain_port << " unavailable: " << ex.what() << "\n";
                    plain.reset();
                }
            }
        } catch (const std::exception& ex) {
            std::cerr << "browser front end disabled: " << ex.what() << "\n";
            web.reset();
        }
    }
    proxy.serve_forever();
    if (web) web->stop();
    if (plain) plain->stop();
    proxy.stop();
    net_shutdown();
    return 0;
}

}  // namespace lrd

int main(int argc, char** argv) { return lrd::run_proxy(argc, argv); }
