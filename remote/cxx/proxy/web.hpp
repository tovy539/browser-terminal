#pragma once

#include "proxy.hpp"

#include <functional>
#include <string>

namespace lrd {

struct WebOptions {
    std::string bind_addr = "0.0.0.0";
    int port = 7901;
    int plain_port = 7902;
    bool https = true;
    std::string cert_dir;
    std::string base_path;
    std::string web_root;
    int https_port_for_notice = 7901;
};

// Empty string means "root". Throws std::runtime_error on '.' / '..' segments.
std::string normalize_base_path(const std::string& value);

class WebFront {
public:
    WebFront(Proxy& proxy, WebOptions opt, std::function<std::string(const std::string& host)> notice = {});
    ~WebFront();
    void start();  // throws std::runtime_error if the port cannot be bound
    void stop();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// Generate or reuse ~/.config/lrd/web-*.crt. Returns false if generation fails.
bool ensure_certificate(const std::string& directory, std::string& cert_path, std::string& key_path, std::string& err);

}  // namespace lrd
