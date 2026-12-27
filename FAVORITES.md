# Project Favorites: 9router-deploy-staging

> Auto-synced with antigravity.db | Precedence: Project overrides Global | Edit & save to auto-sync

## 1. Project Context & Detected Stack
- Project: 9router-deploy-staging
- Root: /home/tuong/Projects/9router-deploy-staging
- Stack: Node.js

## 2. Inherited Global Favorites Summary
- [NOTE] User requested per-project FAVORITES.md and global preference sync
- [PREFER] @[plugin:agy-fast] @[plugin:swarm] /deep-debug , tôi thích giao diện của 9router nhưn tính năng bên omni làm toi ấn tườn có vài thứ rất tốt cho hệ thóng của tôi, xong tôi muốn bạn làm cho bên window của tôi 1 bản đảm bảo 9router hoàn thiện kết noi stoots và sử udnjg claude code xong agy tốt, à 9router hiện tịa linux tôi muốn bổ xung thêm vài nahf cun gcaps như bên omni ấy, như là agy cli,..
- [MUST] luôn kiểm tra số lưới sau khi bật `Triangulate`.
- [MUST] Xử lý riêng cho model sinh từ AI: Luôn chạy `Merge by Distance` (xóa đỉnh trùng), dùng `Decimate` hoặc `Quad Remesh` để dọn lưới rối, sau đó trải lại UV và Bake lại Texture mới từ model gốc sang model lưới nhẹ.
- [MUST] Biến đổi & Tọa độ trước khi xuất: Luôn chạy `Ctrl + A` → `Apply All Transforms` (đưa Scale về `1.0`, Rotation về `0`) và đặt Origin (Pivot) đúng tâm điểm gắn (đỉnh đầu cho mũ, giữa lưng cho cánh).
- [coding/architecture]: Clean layering, micro-kernel, tier-based routing
- [coding/change_style]: Surgical, minimum code, no adjacent refactoring
- [coding/code_quality]: Refuses messy code
- [coding/comment_policy]: Zero explanatory natural-language comments in code; allow shebangs, tool pragmas, and concise argparse help strings
- [coding/dependency_policy]: Vanilla/Standard Library > 3rd Party
- [coding/favorites_system]: Use 2-tier FAVORITES.md (project FAVORITES.md and .agents/FAVORITES.md overriding global ~/.gemini/FAVORITES.md), synced via antigravity.db
- [coding/firmware_style]: Write from scratch over closed libraries
- [coding/ponytail_minimalism]: Enforce Ponytail 7-rung Solution Ladder (YAGNI, stdlib before custom code, shortest working diff)
- [coding/pre_edit_regression_verification]: Verify existing code paths carefully before editing to prevent regressions
- [coding/rust_for_performance_critical_components]: Prefer Rust (pure std when possible) for performance-critical hooks, CLI tools, and low-resource daemons

## 3. Project-Specific Preferences
- [anti_pattern/avoid_chay_thu_nghiem_migration]: Avoid: chạy thử nghiệm, migration hoặc ghi đè trực tiếp lên `$DATA_DIR` thật của người dùng
- [anti_pattern/avoid_deploy_worktree_hien_tai]: Avoid: deploy worktree hiện tại.** Vòng sửa vừa rồi giải quyết được lỗi stream cancellation, mở rộng kiểm tra symlink cho snapshot và đạt **84/84 focused tests PASS** (55 + 29), nhưng preflight đã bắt đúng **5 lỗi kỹ thuật chặn phát hành** ngay trong các thay đổi chưa commit — nặng nhất là phá tương thích Node 20 ở `taintGuard.js`, đứt dây truyền `target` xuống `shellGuard`, và bộ test hồi quy đang bị nhiễu nặng do chạy trong sandbox
- [anti_pattern/avoid_them_tinh_nang_moi]: Avoid: thêm tính năng mới, KHÔNG nhập thêm prompt vào catalog, KHÔNG thay đổi kiến trúc ngoài 5 mục dưới đây
- [anti_pattern/avoid_tinh_truong_hop_thieu]: Avoid: tính trường hợp thiếu credential hoặc bỏ qua là `PASS`
- [anti_pattern/avoid_tu_y_trien_khai]: Avoid: tự ý triển khai các phần hạ tầng nghiên cứu ngoài phạm vi máy hiện tại (Firecracker MicroVM, eBPF kernel module, TEE RA-TLS phần cứng, Z3/CEGIS/E-Graph, RLVR/LoRA) trừ khi có yêu cầu mới sau khi Đợt 0–4 xanh 100%
- [anti_pattern/avoid_xoa_ban_ghi_taint]: Avoid: xóa bản ghi taint/canary đang active)

## 4. Verbatim User Directives Log
- [2026-11-29] [AVOID] **Bảo vệ dữ liệu thật 100%:** Tuyệt đối KHÔNG chạy thử nghiệm, migration hoặc ghi đè trực tiếp lên `$DATA_DIR` thật của người dùng.
- [2026-11-29] [AVOID] Tuyệt đối không tính trường hợp thiếu credential hoặc bỏ qua là `PASS`.
- [2026-11-29] [AVOID] Tuyệt đối KHÔNG tự ý triển khai các phần hạ tầng nghiên cứu ngoài phạm vi máy hiện tại (Firecracker MicroVM, eBPF kernel module, TEE RA-TLS phần cứng, Z3/CEGIS/E-Graph, RLVR/LoRA) trừ khi có yêu cầu mới sau khi Đợt 0–4 xanh 100%.
- [2026-11-29] [AVOID] **Kết luận: Tuyệt đối không deploy worktree hiện tại.** Vòng sửa vừa rồi giải quyết được lỗi stream cancellation, mở rộng kiểm tra symlink cho snapshot và đạt **84/84 focused tests PASS** (55 + 29), nhưng preflight đã bắt đúng **5 lỗi kỹ thuật chặn phát hành** ngay trong các thay đổi chưa commit — nặng nhất là phá tương thích Node 20 ở `taintGuard.js`, đứt dây truyền `target` xuống `shellGuard`, và bộ test hồi quy đang bị nhiễu nặng do chạy trong sandbox.
- [2026-11-29] [AVOID] TUYỆT ĐỐI KHÔNG thêm tính năng mới, KHÔNG nhập thêm prompt vào catalog, KHÔNG thay đổi kiến trúc ngoài 5 mục dưới đây.
- [2026-11-29] [AVOID] Bổ sung retention policy dọn các bản ghi settlement/taint *đã đóng* quá hạn (tuyệt đối không xóa bản ghi taint/canary đang active).
- [2026-12-25] [NOTE] User: “nhớ là tắt thông báo đống thứ từ nãy ấy nhé”, `2026-12-21T14:22:23Z`.
- [2026-12-25] [NOTE] tốt, hãy bắt đầu setup gửi đi, nhớ là join thêm gr trung nữa đi
