# miGarden Khu A · Hợp đồng adapter microSched

Device: `POST /api/migarden/device/exchange`, bearer riêng, JSON `migarden.zone-a.v1`. Không mở session người dùng trên route này. Wire do miGarden giữ, các model tương ứng nằm trong `app.domain.migarden.wire`. Zone/binding cố định: `zone-a` / `zone-a-v1`.

Human: session microSched. Mutations gửi JSON, `X-MiGarden-CSRF: 1`, Origin đúng origin của app, Sec-Fetch-Site cùng origin khi header có mặt. Không có offline outbox. Tất cả ngày-giờ trong JSON là UTC; ngày hiển thị và bộ lọc theo Hà Nội (UTC+7).

| API | Input | Response |
|---|---|---|
| GET state | — | `zone_id, binding_ref, server_time, connection, last_seen_at, snapshot, snapshot_received_at, active_session_purpose, config, start_block_reason, stop_available, start_request, stop_request, next_schedule, health` |
| GET config | — | `desired, desired_saved_at, applied, applied_confirmed_at, application_status, reason` |
| PUT config | `{expected_config_ref, policy, schedule}` | Cùng model GET config; 409 nếu CAS sai, 422 nếu nội dung sai. Các key policy/schedule y hệt wire |
| GET config/versions | Bộ lọc ngày, limit/cursor | Danh sách các bản đã lưu theo ref và trạng thái áp dụng |
| GET config/versions/{config_ref} | Ref bất biến | Bundle, thay đổi lịch so với bản trước và bằng chứng Controller |
| GET health | Bộ lọc ngày, limit/cursor | `{items, next_cursor, boots, coverage, time_basis}` với coverage `partial`, theo giờ server nhận |
| POST start/preview | `{duration_seconds, purpose?}` | `{preview_id, expires_at, context: {zone_id, binding_ref, config_ref, boot_id, control_epoch}, duration_seconds, purpose}` |
| POST start/confirm | `{preview_id, expected_purpose?}` | `{request_id, kind, status, reason, confirmed_at, expires_at, duration_seconds, config_ref, purpose}`. Lặp lại cùng preview đã confirm đọc kết quả cùng ID và mục đích |
| POST stop | `{}` | Cùng response request; ghi yêu cầu, không trả giả rằng đã dừng |
| GET history | `limit` 1–50, cursor, from_day/to_day, source, result (tùy chọn) | `{items, next_cursor, coverage}`. Mỗi item giữ event/received time, source, purpose, ref, result và duration đã báo nếu có |
| GET history (N02) | `view=sessions`, cùng tham số lọc/phân trang và `category` (`all`, `watering` hoặc `configuration`) | `{items, next_cursor, coverage, totals}`; một dòng mỗi phiên có báo cáo bền, thêm các thao tác riêng kể cả Dừng khi đã tắt. Mỗi dòng có `started_at`, `ended_at` và `evidence` từ bản ghi liên quan. View mặc định trả event. Timeline có mục đổi/tạm dừng/tiếp tục lịch và báo cáo áp dụng nếu có bằng chứng, tách khỏi phiên tưới. |
| GET daily | `days` là 7 hoặc 30 | `{days: [{day, schedule_seconds, remote_seconds, local_button_seconds, plant_seconds, coverage}], forecast}` |

Web mặc định **Tưới tự do** (`free`), có thể chọn **Tưới cây** (`plant`). API giữ `null` nếu client cũ bỏ qua mục đích. Bản xem trước giữ mục đích cùng thời lượng và bối cảnh. `expected_purpose` chỉ kiểm tra giá trị đã lưu, kể cả khi gửi lại sau mất phản hồi. Giá trị khác trả 409 `preview_purpose_mismatch`. START lưu mục đích từ bản xem trước. STOP luôn có `purpose: null`.

Phiên từ web lấy mục đích qua báo cáo phiên khớp START đã cấp quyền, cùng request, boot và bản cấu hình. Phiên theo lịch được tính **Tưới cây** khi báo cáo phiên khớp bản cấu hình bất biến có lịch bật. Lượt từ nút và lượt web cũ thiếu mục đích giữ `null`. **Bật đầu ra · Tự do** là nhãn tóm tắt cho lượt tay chưa có mục đích. Chi tiết hiển thị **Chưa ghi nhận**.

Dữ liệu theo ngày giữ ba tổng theo nguồn. `plant_seconds` là phần thời gian đã báo thuộc **Tưới cây**, chia qua nửa đêm cùng quy tắc với tổng đầu ra. Trường này là `null` khi chưa có thời lượng Tưới cây đã ghi nhận trong ngày. Chạy migration `0024` trước khi bật app mới. Schema mở rộng chấp nhận app cũ. Khi quay về app cũ, giữ cột để giữ các mục đích đã ghi.

`connection`: `unconfigured | waiting | fresh | stale`. `application_status`: `not_saved | pending | applied | rejected`. `snapshot` là projection wire, có thể null. Stale không làm mới bởi event cũ. `next_schedule`/`forecast`: `{status, config_ref, next_at, day, duration_seconds, day_total_seconds}`; forecast của bản **đã áp dụng**, không phải cam kết Controller sẽ thực thi. Wire v1 không có watermark xác nhận đầy đủ một ngày; ngày không có duration định vị được giữ unknown, có tổng đã báo thì partial.

Lịch sử phiên tưới lọc ngày Hà Nội của report kết thúc, hoặc của report bắt đầu nếu phiên chưa có terminal. Dòng không rõ ngày vẫn xem được khi bỏ lọc ngày. Tổng dùng toàn bộ kết quả lọc trong tối đa 31 ngày, không phụ thuộc trang hiện tại. Phiên kết thúc qua nửa đêm được cộng trọn thời lượng đã báo vào ngày terminal của Lịch sử; biểu đồ ngày vẫn chia theo phần thời gian nằm trong mỗi ngày. Nếu bộ lọc quá rộng, vượt trần 4.096 phiên đo được hoặc không có căn cứ, không hiện tổng ước lượng; thời lượng thiếu giữ `null`. Thao tác Dừng không có phiên không góp vào tổng.

`pending → received → granted → started → completed|stopped|fault` mô tả các mức bằng chứng của START; có thể `rejected|canceled|expired|unknown`. Báo cáo phục hồi hợp lệ cho lượt bị gián đoạn có thể chuyển command từ `unknown` sang `recovered`. Grant được commit trước response, không phát lại sau mất response. Hết hạn sau grant không chứng minh chưa tác động. STOP dùng `stop_requested|stop_received|stop_confirmed|stop_unconfirmed|stop_stale|rejected`. `stop_processed` là biên nhận xử lý của Controller gắn với STOP ID; `stop_unconfirmed` tiếp tục giao/đối soát cùng ID và chặn START; hết hạn chờ không tự xóa. `stop_confirmed` có nghĩa đã yêu cầu CLOSE hoặc báo đã off, chưa chứng minh dòng nước đã ngừng. Epoch/off đơn thuần không gán thành remote STOP đã tới. `occurrence_decided` chỉ ghi nhận cơ hội lịch, không tạo phiên hoặc phút tưới. Output/receipt là bằng chứng báo cáo của Controller. Xác nhận van và dòng nước thuộc kiểm tra tại nguồn.

Controller v1 có thể gửi `X-MiGarden-Extension: quiet-health-v1` và trường `health` tùy chọn. Exchange authoritative trả `extension: quiet-health-v1` sau commit. Khi idle được trì hoãn, HTTP 202 trả `{protocol: "migarden.wait.v1", retry_after_seconds: 5}`; snapshot, config, control, đồng hồ và ACK vẫn chờ exchange authoritative. Health phù hợp boot hiện hành có thể lưu mẫu đầu tiên mỗi giờ UTC theo giờ nhận. Health vắng hoặc sai shape được bỏ qua. [Nhịp đồng bộ](recovery-latency.vi.md)

Provision QA từ `backend`:

```powershell
uv run --frozen python -m scripts.provision_migarden_qa issue --device-id qa-controller-a --output ../.local/n01/qa-device.token
uv run --frozen python -m scripts.provision_migarden_qa revoke --device-id qa-controller-a
```

Dùng `APP_ENV=local`, `DATABASE_URL` chỉ rõ DB loopback `microsched_n01_*` đã migrate, `MIGARDEN_ENABLED=true` khi chạy app. File chỉ gồm token dạng text; không ghi Wi-Fi/CA/host hay in giá trị. Parent cấp file đích riêng bên dưới `.local` của checkout này và chỉ đọc qua runner riêng. QA identity `qa-controller-a`; production sử dụng identity và credential được cấp riêng dưới quyền phát hành, không tái dùng file/row QA.
