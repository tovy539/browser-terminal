#include "proxy.hpp"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <ctime>
#include <iostream>

namespace lrd {
namespace {
constexpr int kRelayChunk = 65536;
constexpr int kDataTimeoutMs = 10000;
}

Proxy::Proxy(std::string bind_addr, int port, bool verbose, std::string target_host, int target_port)
    : bind_(std::move(bind_addr)),
      port_(port),
      target_host_(std::move(target_host)),
      target_port_(target_port),
      log_(verbose) {
    // The session relay has no agents to track, so it does not need the list-pushing thread.
    if (!direct()) updater_ = std::thread([this] { update_loop(); });
}

Proxy::~Proxy() { stop(); }

void Proxy::stop() {
    bool was = running_.exchange(false);
    if (!was) return;
    listener_.shutdown();
    update_cv_.notify_all();
    idle_cv_.notify_all();
    if (updater_.joinable()) updater_.join();
    log_.stop();
}

std::string Proxy::session_info_json() const {
    if (!direct()) return "{\"mode\":\"list\"}";
    return "{\"mode\":\"direct\",\"name\":\"远程控制\",\"target\":\"" +
           json_escape(target_host_ + ":" + std::to_string(target_port_)) + "\"}";
}

void Proxy::notify(const std::string& reason) {
    {
        std::lock_guard<std::mutex> lock(update_mu_);
        update_reason_ = reason;
        update_flag_ = true;
    }
    update_cv_.notify_all();
}

void Proxy::update_loop() {
    while (running_) {
        std::string reason;
        {
            std::unique_lock<std::mutex> lock(update_mu_);
            update_cv_.wait_for(lock, std::chrono::milliseconds(500), [&] { return update_flag_ || !running_; });
            if (!running_) return;
            if (!update_flag_) continue;
            update_flag_ = false;
            reason = update_reason_;
        }
        try {
            push_list(reason);
        } catch (...) {
            log_.log("list push failed");
        }
    }
}

std::vector<uint8_t> Proxy::build_list() {
    struct Row {
        int id, clients;
        uint16_t flags;
        std::string name, desc, addr;
    };
    std::vector<Row> rows;
    {
        std::lock_guard<std::mutex> lock(mu_);
        for (auto& kv : servers_) {
            auto& e = kv.second;
            rows.push_back({e->id, e->clients, e->flags, e->name, e->desc, e->peer.text()});
        }
    }
    std::vector<uint8_t> out;
    append_u16(out, (uint16_t)rows.size());
    for (auto& r : rows) {
        append_u32(out, (uint32_t)r.id);
        append_u16(out, (uint16_t)r.clients);
        append_u16(out, r.flags);
        append_str(out, r.name);
        append_str(out, r.desc);
        append_str(out, r.addr);
    }
    return out;
}

std::string Proxy::web_list_json(const std::vector<uint8_t>& payload) {
    std::vector<ServerInfo> list;
    parse_server_list(payload.data(), payload.size(), list);
    std::string json = "[";
    for (size_t i = 0; i < list.size(); i++) {
        if (i) json += ",";
        const auto& e = list[i];
        json += "{\"id\":" + std::to_string(e.id) + ",\"name\":\"" + json_escape(e.name) + "\",\"desc\":\"" +
                json_escape(e.desc) + "\",\"addr\":\"" + json_escape(e.addr) + "\",\"clients\":" +
                std::to_string(e.clients) + ",\"needs_password\":" + (e.needs_password() ? "true" : "false") + "}";
    }
    json += "]";
    return json;
}

void Proxy::push_list(const std::string& reason) {
    auto payload = build_list();
    std::string web = web_list_json(payload);
    std::vector<std::shared_ptr<Watcher>> copy;
    {
        std::lock_guard<std::mutex> lock(watch_mu_);
        for (auto& kv : watchers_) copy.push_back(kv.second);
    }
    int sent = 0;
    for (auto& w : copy) {
        if (!poll_writable(w->pipe->poll_fd())) continue;
        std::lock_guard<std::mutex> lock(w->mu);
        if (w->has_last && w->last == payload) continue;
        bool ok = false;
        if (w->web) ok = w->pipe->send_text("{\"type\":\"servers\",\"list\":" + web + "}");
        else ok = send_frame(*w->pipe, kProxyMagic, P_SERVER_UPDATE, payload);
        if (ok) {
            w->last = payload;
            w->has_last = true;
            sent++;
        } else drop_watcher(*w->pipe);
    }
    if (!copy.empty()) log_.vlog("pushed list to " + std::to_string(sent) + "/" + std::to_string(copy.size()) +
                                 " client(s): " + reason);
}

std::shared_ptr<Proxy::Watcher> Proxy::add_watcher(Pipe& pipe, bool web) {
    auto w = std::make_shared<Watcher>();
    w->pipe = &pipe;
    w->web = web;
    std::lock_guard<std::mutex> lock(watch_mu_);
    watchers_[&pipe] = w;
    return w;
}

void Proxy::drop_watcher(Pipe& pipe) {
    std::lock_guard<std::mutex> lock(watch_mu_);
    watchers_.erase(&pipe);
}

void Proxy::relay(Pipe& src, Pipe& dst, const std::string& label) {
    int total = 0;
    uint8_t buf[kRelayChunk];
    for (;;) {
        int n = src.read(buf, kRelayChunk);
        if (n <= 0) break;
        if (!dst.write_all(buf, (size_t)n)) break;
        total += n;
    }
    log_.vlog("relay " + label + " finished after " + std::to_string(total) + " bytes");
    src.shutdown();
    dst.shutdown();
}

void Proxy::serve_server(TcpPipe sock, Peer peer, const std::vector<uint8_t>& payload) {
    std::string name, desc;
    uint16_t flags = 0;
    if (!parse_hello_server(payload.data(), payload.size(), name, desc, flags)) {
        log_.log("bad HELLO_SERVER from " + peer.text());
        send_frame(sock, kProxyMagic, P_ERROR, (const uint8_t*)"malformed HELLO_SERVER", 23);
        return;
    }
    auto entry = std::make_shared<ServerEntry>();
    {
        std::lock_guard<std::mutex> lock(mu_);
        entry->id = next_id_++;
        entry->peer = peer;
        entry->name = name.empty() ? ("lrd_server-" + std::to_string(entry->id)) : name;
        entry->desc = desc;
        entry->flags = flags;
        entry->connected_at = (double)std::time(nullptr);
        servers_[entry->id] = entry;
    }
    entry->sock = std::move(sock);
    log_.log("server registered: [" + std::to_string(entry->id) + "] " + entry->name + " (" + peer.text() + ")");
    notify("server [" + std::to_string(entry->id) + "] " + entry->name + " came online");
    uint8_t idb[4];
    put_u32(idb, (uint32_t)entry->id);
    if (!send_frame(entry->sock, kProxyMagic, P_REGISTERED, idb, 4)) {
        std::lock_guard<std::mutex> lock(mu_);
        servers_.erase(entry->id);
        return;
    }
    if (!entry->sock.set_keepalive(15, 5, 3))
        log_.log("server [" + std::to_string(entry->id) + "] " + entry->name + ": could not arm TCP keepalive");
    uint8_t scratch[kRelayChunk];
    while (running_) {
        // A readable control socket is a disconnect or unexpected data. A timeout is silence.
        entry->sock.set_recv_timeout_ms(500);
        int n = entry->sock.read(scratch, 1);
        if (!running_) break;
        if (n == -2) continue;
        if (n <= 0) break;
        entry->sock.set_recv_timeout_ms(50);
        entry->sock.read(scratch, kRelayChunk);
    }
    bool removed = false;
    {
        std::lock_guard<std::mutex> lock(mu_);
        removed = servers_.erase(entry->id) > 0;
    }
    if (removed) {
        log_.log("server gone: [" + std::to_string(entry->id) + "] " + entry->name);
        notify("server [" + std::to_string(entry->id) + "] " + entry->name + " went away");
    }
}

bool Proxy::serve_data(TcpPipe sock, Peer peer, const std::vector<uint8_t>& payload) {
    if (payload.size() < 4) {
        send_frame(sock, kProxyMagic, P_ERROR, (const uint8_t*)"malformed HELLO_DATA", 20);
        return false;
    }
    uint32_t token = get_u32(payload.data());
    std::shared_ptr<Pending> request;
    {
        std::lock_guard<std::mutex> lock(mu_);
        auto it = pending_.find((int)token);
        if (it != pending_.end() && !it->second->data) {
            it->second->data = std::make_unique<TcpPipe>(std::move(sock));
            request = it->second;
        }
    }
    if (!request || !request->data) {
        log_.vlog("unexpected HELLO_DATA (token " + std::to_string(token) + ") from " + peer.text());
        send_frame(sock, kProxyMagic, P_ERROR, (const uint8_t*)"unknown or duplicate token", 26);
        return false;
    }
    log_.vlog("server session connection for token " + std::to_string(token) + " from " + peer.text());
    {
        std::lock_guard<std::mutex> lock(request->mu);
        request->ready = true;
    }
    request->cv.notify_all();
    return true;
}

void Proxy::serve_client(TcpPipe& sock, Peer peer) {
    log_.log("client connected " + peer.text());
    auto watcher = add_watcher(sock, false);
    while (running_) {
        auto payload = build_list();
        {
            std::lock_guard<std::mutex> lock(watcher->mu);
            watcher->last = payload;
            watcher->has_last = true;
        }
        if (!send_frame(sock, kProxyMagic, P_SERVER_LIST, payload)) break;
        Wire message;
        std::string err;
        if (!recv_frame(sock, kProxyMagic, message, err)) {
            if (!err.empty()) log_.log("bad frame from client " + peer.text() + ": " + err);
            else log_.log("client left " + peer.text());
            break;
        }
        if (message.type == P_LIST) continue;
        if (message.type != P_SELECT) continue;
        if (message.payload.size() < 4) {
            send_frame(sock, kProxyMagic, P_ERROR, (const uint8_t*)"malformed SELECT", 16);
            continue;
        }
        drop_watcher(sock);
        uint32_t id = get_u32(message.payload.data());
        std::shared_ptr<ServerEntry> entry;
        {
            std::lock_guard<std::mutex> lock(mu_);
            auto it = servers_.find((int)id);
            if (it != servers_.end()) entry = it->second;
        }
        if (!entry) {
            log_.log("client " + peer.text() + " rejected: no server " + std::to_string(id));
            std::string reason = "no server with id " + std::to_string(id);
            send_frame(sock, kProxyMagic, P_ERROR, reinterpret_cast<const uint8_t*>(reason.data()), (uint32_t)reason.size());
            watcher = add_watcher(sock, false);
            continue;
        }
        if (pair(sock, peer, entry)) return;
        watcher = add_watcher(sock, false);
    }
    drop_watcher(sock);
}

bool Proxy::pair(Pipe& client, const Peer& peer, std::shared_ptr<ServerEntry> entry) {
    auto request = std::make_shared<Pending>();
    int token = 0;
    {
        std::lock_guard<std::mutex> lock(mu_);
        token = next_token_++;
        request->token = token;
        request->client = &client;
        pending_[token] = request;
    }
    uint8_t tok[4];
    put_u32(tok, (uint32_t)token);
    bool sent = false;
    {
        std::lock_guard<std::mutex> lock(entry->send_mu);
        sent = send_frame(entry->sock, kProxyMagic, P_NEW_CLIENT, tok, 4);
    }
    if (!sent) {
        std::lock_guard<std::mutex> lock(mu_);
        pending_.erase(token);
        servers_.erase(entry->id);
        log_.log("server [" + std::to_string(entry->id) + "] went away before it could serve " + peer.text());
        return false;
    }
    log_.log("client " + peer.text() + " -> [" + std::to_string(entry->id) + "] " + entry->name + ": requested a session");
    bool arrived = false;
    {
        std::unique_lock<std::mutex> lock(request->mu);
        arrived = request->cv.wait_for(lock, std::chrono::milliseconds(kDataTimeoutMs), [&] { return request->ready; });
    }
    if (!arrived) {
        int strikes = 0;
        {
            std::lock_guard<std::mutex> lock(mu_);
            pending_.erase(token);
            entry->failed_dials++;
            strikes = entry->failed_dials;
        }
        log_.log("server [" + std::to_string(entry->id) + "] did not open a session in 10s (failure " +
                 std::to_string(strikes) + " in a row)");
        std::string reason = strikes >= 2 ? "server did not open a session (device removed from list)"
                                           : "server did not open a session";
        if (strikes >= 2) {
            std::lock_guard<std::mutex> lock(mu_);
            if (servers_.erase(entry->id))
                notify("server [" + std::to_string(entry->id) + "] " + entry->name + " went away");
        }
        send_frame(client, kProxyMagic, P_ERROR, reinterpret_cast<const uint8_t*>(reason.data()), (uint32_t)reason.size());
        return false;
    }
    std::unique_ptr<TcpPipe> data;
    {
        std::lock_guard<std::mutex> lock(mu_);
        pending_.erase(token);
        entry->clients++;
        entry->failed_dials = 0;
        data = std::move(request->data);
    }
    notify("viewer joined [" + std::to_string(entry->id) + "]");
    if (!data || !send_frame(*data, kProxyMagic, P_PAIRED, nullptr, 0) ||
        !send_frame(client, kProxyMagic, P_PAIRED, nullptr, 0)) {
        std::lock_guard<std::mutex> lock(mu_);
        entry->clients--;
        log_.log("failed to pair " + peer.text() + " with [" + std::to_string(entry->id) + "]");
        return false;
    }
    log_.log("paired [" + std::to_string(entry->id) + "] " + entry->name + " <-> client " + peer.text() + " (" +
             std::to_string(entry->clients) + " watching)");
    std::thread upstream([&] { relay(*data, client, "server[" + std::to_string(entry->id) + "]->client"); });
    relay(client, *data, "client->server[" + std::to_string(entry->id) + "]");
    if (upstream.joinable()) upstream.join();
    int left = 0;
    {
        std::lock_guard<std::mutex> lock(mu_);
        entry->clients = std::max(0, entry->clients - 1);
        left = entry->clients;
    }
    notify("viewer left [" + std::to_string(entry->id) + "]");
    std::string why = client.ended_because.empty() ? "closed or relay error" : client.ended_because;
    log_.log("client " + peer.text() + " left [" + std::to_string(entry->id) + "] (" + std::to_string(left) +
             " watching) viewer_side=" + why);
    return true;
}

void Proxy::serve_web_client(Pipe& pipe, const Peer& peer) {
    if (direct()) {
        serve_web_direct(pipe, peer);
        return;
    }
    log_.log("web client connected " + peer.text());
    auto watcher = add_watcher(pipe, true);
    while (running_) {
        auto payload = build_list();
        {
            std::lock_guard<std::mutex> lock(watcher->mu);
            watcher->last = payload;
            watcher->has_last = true;
        }
        if (!pipe.send_text("{\"type\":\"servers\",\"list\":" + web_list_json(payload) + "}")) break;
        std::string text;
        int kind = pipe.recv_text(text);
        if (kind <= 0) break;
        std::string type;
        json_field_string(text, "type", type);
        if (type == "refresh" || type.empty()) continue;
        if (type != "select") {
            pipe.send_text("{\"type\":\"error\",\"message\":\"unknown request\"}");
            continue;
        }
        int id = -1;
        if (!json_field_int(text, "id", id)) {
            pipe.send_text("{\"type\":\"error\",\"message\":\"malformed request\"}");
            continue;
        }
        std::shared_ptr<ServerEntry> entry;
        {
            std::lock_guard<std::mutex> lock(mu_);
            auto it = servers_.find(id);
            if (it != servers_.end()) entry = it->second;
        }
        if (!entry) {
            pipe.send_text("{\"type\":\"error\",\"message\":\"that device is no longer connected\"}");
            continue;
        }
        drop_watcher(pipe);
        if (pair(pipe, peer, entry)) return;
        watcher = add_watcher(pipe, true);
    }
    drop_watcher(pipe);
    log_.log("web client left " + peer.text());
}

// One browser websocket gets one fresh TCP connection to the target agent. The relay does not
// speak LRPX to the agent in this mode: the agent listens in direct LRDP mode, so after P_PAIRED
// the bytes are forwarded untouched (video, audio, input, clipboard and auth all stay end to end).
void Proxy::serve_web_direct(Pipe& pipe, const Peer& peer) {
    const std::string target_text = target_host_ + ":" + std::to_string(target_port_);
    log_.log("web session " + peer.text() + " -> " + target_text);
    TcpPipe target;
    if (!target.connect_to(target_host_, target_port_, 10000)) {
        log_.log("cannot connect to target " + target_text);
        std::string message = "无法连接设备 " + target_text;
        pipe.send_text("{\"type\":\"error\",\"message\":\"" + json_escape(message) + "\"}");
        return;
    }
    target.set_nodelay();
    if (!send_frame(pipe, kProxyMagic, P_PAIRED, nullptr, 0)) {
        target.shutdown();
        return;
    }

    // Exactly one thread may perform the shutdown pair. Otherwise both pumps can try to close the
    // same descriptor concurrently when the first direction ends.
    std::mutex done_mu;
    bool done = false;
    auto finish = [&](bool deliver) {
        bool first = false;
        {
            std::lock_guard<std::mutex> lock(done_mu);
            if (!done) {
                done = true;
                first = true;
            }
        }
        if (!first) return;
        if (deliver) {
            pipe.shutdown();
            target.shutdown();
        }
    };
    auto pump = [&](Pipe& src, Pipe& dst, const std::string& label) {
        int total = 0;
        uint8_t buf[kRelayChunk];
        for (;;) {
            int n = src.read(buf, kRelayChunk);
            if (n <= 0) break;
            if (!dst.write_all(buf, (size_t)n)) break;
            total += n;
        }
        log_.vlog("session relay " + label + " finished after " + std::to_string(total) + " bytes");
        finish(true);
    };
    std::thread upstream([&] { pump(target, pipe, target_text + "->web"); });
    pump(pipe, target, "web->" + target_text);
    if (upstream.joinable()) upstream.join();
    log_.log("web session " + peer.text() + " -> " + target_text + " closed");
}

void Proxy::handle(TcpPipe sock, Peer peer) {
    bool consumed = false;
    Wire message;
    std::string err;
    if (!recv_frame(sock, kProxyMagic, message, err)) {
        if (!err.empty()) log_.log("bad handshake from " + peer.text() + ": " + err);
        return;
    }
    if (message.type == P_HELLO_SERVER) serve_server(std::move(sock), peer, message.payload);
    else if (message.type == P_HELLO_CLIENT) serve_client(sock, peer);
    else if (message.type == P_HELLO_DATA) consumed = serve_data(std::move(sock), peer, message.payload);
    else {
        log_.log("unexpected message " + std::to_string(message.type) + " from " + peer.text());
        send_frame(sock, kProxyMagic, P_ERROR, (const uint8_t*)"expected HELLO_SERVER, HELLO_CLIENT or HELLO_DATA", 48);
    }
    if (!consumed) sock.close();
}

void Proxy::serve_forever() {
    if (direct()) {
        log_.log("session relay ready, target " + target_host_ + ":" + std::to_string(target_port_) +
                 " (no LRPX registration port)");
        std::unique_lock<std::mutex> lock(idle_mu_);
        idle_cv_.wait(lock, [this] { return !running_; });
        log_.log("relay stopped");
        return;
    }
    std::string err;
    listener_ = TcpPipe::listen_on(bind_, port_, 64, err);
    if (!listener_.valid()) {
        log_.log(err.empty() ? "listen failed" : err);
        return;
    }
    log_.log("lrd proxy listening on " + bind_ + ":" + std::to_string(port_));
    while (running_) {
        std::string host;
        int port = 0;
        TcpPipe sock = listener_.accept(host, port);
        if (!sock.valid()) {
            if (!running_) break;
            continue;
        }
        sock.set_nodelay();
        Peer peer{host, port};
        std::thread(&Proxy::handle, this, std::move(sock), peer).detach();
    }
    log_.log("proxy stopped");
}

}  // namespace lrd
