#pragma once

#include "net.hpp"

#include <atomic>
#include <condition_variable>
#include <map>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace lrd {

struct Peer {
    std::string host;
    int port = 0;
    std::string text() const { return host + ":" + std::to_string(port); }
};

class Proxy {
public:
    // target_host empty => legacy registration relay on bind_addr:port.  With a target the
    // process is a per-session relay: every browser websocket opens a fresh TCP connection to
    // target_host:target_port and no agent registration port is exposed.
    Proxy(std::string bind_addr, int port, bool verbose, std::string target_host = std::string(),
          int target_port = 0);
    ~Proxy();
    void serve_forever();
    void stop();
    Logger& logger() { return log_; }
    bool direct() const { return !target_host_.empty(); }
    // JSON for GET <base>/session-info: the page uses this to choose between auto-connect and
    // the legacy device list.
    std::string session_info_json() const;
    // Browser session. The pipe's read/write speak raw bytes; send_text speaks JSON.
    void serve_web_client(Pipe& pipe, const Peer& peer);

private:
    struct ServerEntry {
        int id = 0;
        TcpPipe sock;
        Peer peer;
        std::string name, desc;
        uint16_t flags = 0;
        int clients = 0;
        int failed_dials = 0;
        double connected_at = 0;
        std::mutex send_mu;
    };
    struct Pending {
        int token = 0;
        Pipe* client = nullptr;
        std::unique_ptr<TcpPipe> data;
        std::mutex mu;
        std::condition_variable cv;
        bool ready = false;
    };
    struct Watcher {
        Pipe* pipe = nullptr;
        bool web = false;
        std::mutex mu;
        std::vector<uint8_t> last;
        bool has_last = false;
    };

    void handle(TcpPipe sock, Peer peer);
    void serve_server(TcpPipe sock, Peer peer, const std::vector<uint8_t>& payload);
    void serve_client(TcpPipe& sock, Peer peer);
    bool serve_data(TcpPipe sock, Peer peer, const std::vector<uint8_t>& payload);
    bool pair(Pipe& client, const Peer& peer, std::shared_ptr<ServerEntry> entry);
    void relay(Pipe& src, Pipe& dst, const std::string& label);
    void serve_web_direct(Pipe& pipe, const Peer& peer);
    std::vector<uint8_t> build_list();
    std::string web_list_json(const std::vector<uint8_t>& payload);
    void notify(const std::string& reason);
    void update_loop();
    void push_list(const std::string& reason);
    std::shared_ptr<Watcher> add_watcher(Pipe& pipe, bool web);
    void drop_watcher(Pipe& pipe);

    std::string bind_;
    int port_;
    std::string target_host_;
    int target_port_ = 0;
    Logger log_;
    std::mutex mu_;
    std::map<int, std::shared_ptr<ServerEntry>> servers_;
    std::map<int, std::shared_ptr<Pending>> pending_;
    std::mutex watch_mu_;
    std::map<Pipe*, std::shared_ptr<Watcher>> watchers_;
    std::condition_variable update_cv_;
    std::mutex update_mu_;
    bool update_flag_ = false;
    std::string update_reason_;
    int next_id_ = 1;
    int next_token_ = 1;
    std::atomic<bool> running_{true};
    TcpPipe listener_;
    std::thread updater_;
    std::mutex idle_mu_;
    std::condition_variable idle_cv_;
};

int run_proxy(int argc, char** argv);

}  // namespace lrd
