# Ghép upstream 0.5.123 với bản vá riêng — 23/11/2026

Baseline fork: `421dbb7cbef757984b32a0393321f53f8778f009`. Upstream được ghim tại `5ae63d22847e07042e235b40e1d926b65e509013`. Nhánh `codex/pre-upgrade-20261123` giữ lịch sử trước khi nâng cấp. Không ép ghi đè tag119 đã bị upstream di chuyển.

## Hành vi sau khi ghép

- Nhận các tính năng và bản sửa upstream123: Antigravity Hub identity/prompt rejection, long decode và model catalog, Kiro fallback, provider/quota mới, audio/embeddings, cache/stream và dependency mới.
- Carbon bare giữ mặc định **medium** trên API và MITM, theo yêu cầu tương thích. Explicit low/medium/high giữ đúng tier; model lạ vẫn passthrough bằng strict mapping. Hydrogen/Neon theo upstream; Claude5.5 bare medium.
- Giữ cancellation xuyên suốt, TLS/hostname, deadline long-prefill200 giây và capacity fallback. Không khôi phục giới hạn output8.192.
- Thêm kiểm tra hủy cho retry prompt và long decode cả JSON/SSE. JSON bị hủy không được coi là partial success. Hủy reader truyền signal tới continuation đang chạy, không phát sinh hop tiếp theo.
- REQUEST_DIAG nối các lần thử bằng requestId nội bộ, account hash, model thực gửi/thinking tier, thời gian tới headers, deadline và số lần retry/continuation. Fallback ghi mã trạng thái và nguyên nhân tổng quát. Không thêm prompt, header, token, continuation token hay raw error body vào các event mới.
- REA allow vẫn tắt mặc định. Long decode mở rộng đầu ra, không phải tự nén lịch sử; auto-compaction chưa được triển khai.

## Kiểm chứng và bảo toàn dữ liệu

Đã xử lý bốn conflict theo hành vi, không chọn nguyên một phía. Bổ sung test Carbon API/MITM, hủy trước/trong continuation, hủy prompt retry và tính riêng tư của log. Cập nhật harness cancellation và chuẩn hóa snapshot theo build version, hệ điều hành, múi giờ và UUID request; vẫn so sánh các header giao thức.

Regression offline: **1.562 Vitest qua**, 3 pending (skip/TODO của suite), không có test thất bại; **9 node:test NVIDIA qua**. Production build Next16.4.6 và bundle MITM tự chứa đã qua. Smoke dùng DATA_DIR/cổng riêng và Node của bản cài trước triển khai. Kết quả probe thật được ghi riêng trong records local. Không dùng một probe ngắn để khẳng định mọi chat dài đã hết chậm.

Backup DB nhất quán, CLI/dependency, MITM, hosts và records được giữ ngoài repo. Triển khai phải xác minh PID/path/manifest, health và TLS, đồng thời giữ app cũ để rollback. Không đổi activation/priority, credentials, alias, hosts hoặc CA ngoài yêu cầu.

## Giới hạn

Identity/prompt fixes có thể khắc phục một số lượt bị từ chối; chúng không chứng minh mọi timeout60s hay tài khoản chậm đã được giải quyết. Thay đổi system prompt khi retry cần giữ nguyên phần văn bản gốc trong user turn theo thiết kế upstream; không tự bật REA hoặc sửa nội dung chat đã lưu.
