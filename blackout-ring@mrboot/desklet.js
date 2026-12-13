const Desklet = imports.ui.desklet;
const Settings = imports.ui.settings;
const { St, GLib, Gio, Clutter, Soup } = imports.gi;
const Cairo = imports.cairo;
const Mainloop = imports.mainloop;
const ByteArray = imports.byteArray;
const Schedule = require("./schedule");

// 25 — Киев, 902 — ДТЭК «Киевские электросети»
const URL = "https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/25/dsos/902/planned-outages";

const GREEN = [0.30, 0.82, 0.55];
const RED = [0.94, 0.36, 0.36];
const GREY = [0.55, 0.57, 0.60];

class BlackoutRing extends Desklet.Desklet {
    constructor(metadata, deskletId) {
        super(metadata, deskletId);
        this.text = null;        // последний удачный ответ, он же лежит в кэше
        this.data = null;
        this.fresh = false;      // false, если последний запрос не удался
        this.loadedAt = 0;
        this.requestedAt = 0;
        this.cancellable = null;
        this.timer = 0;
        this.cachePath = GLib.build_filenamev([GLib.get_user_cache_dir(), "blackout-ring", "schedule.json"]);

        this.settings = new Settings.DeskletSettings(this, metadata.uuid, deskletId);
        this.settings.bind("group", "group", () => this._parse());
        this.settings.bind("size", "size", () => this._layout());
        this.settings.bind("interval", "interval", null);
        this.settings.bind("pinned", "pinned", () => this._showList());

        this.session = new Soup.Session({ timeout: 30 });

        this.root = new St.BoxLayout({ vertical: true });
        this.dial = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        this.area = new St.DrawingArea({ x_expand: true, y_expand: true });
        this.area.connect("repaint", area => this._draw(area));
        this.center = new St.BoxLayout({
            vertical: true, x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER
        });
        this.title = new St.Label({ x_align: Clutter.ActorAlign.CENTER });
        this.until = new St.Label({ x_align: Clutter.ActorAlign.CENTER });
        this.left = new St.Label({ x_align: Clutter.ActorAlign.CENTER });
        for (let label of [this.title, this.until, this.left]) this.center.add_actor(label);
        this.dial.add_actor(this.area);
        this.dial.add_actor(this.center);

        // Список виден при наведении, а клик закрепляет его
        this.panel = new St.BoxLayout({ vertical: true });
        this.list = new St.BoxLayout({ vertical: false });
        this.status = new St.Label();
        this.panel.add_actor(this.list);
        this.panel.add_actor(this.status);
        this.columns = ["Сегодня", "Завтра"].map(name => {
            let box = new St.BoxLayout({ vertical: true });
            let head = new St.Label({ text: name });
            let body = new St.Label();
            box.add_actor(head);
            box.add_actor(body);
            this.list.add(box, { expand: true, x_fill: true, y_fill: false, y_align: St.Align.START });
            return { box, head, body };
        });

        this.root.add_actor(this.dial);
        this.root.add_actor(this.panel);
        this.setContent(this.root);
        this.actor.track_hover = true;
        this.actor.connect("notify::hover", () => this._showList());
        this._showList();

        this._loadCache();
        this._layout();
        this._refresh();
        this.timer = Mainloop.timeout_add_seconds(15, () => this._tick());
    }

    _layout() {
        let s = this.size;
        let px = k => Math.round(s * k);
        this.root.set_style(`width: ${s}px;`);
        this.dial.set_style(`width: ${s}px; height: ${s}px;`);
        this.area.set_style(`width: ${s}px; height: ${s}px;`);
        this.until.set_style(`font-size: ${px(0.13)}px; font-weight: bold; color: #ffffff;`);
        this.left.set_style(`font-size: ${px(0.065)}px; color: rgba(255,255,255,0.88);`);
        this.panel.set_style(`margin-top: ${px(0.04)}px; padding: ${px(0.05)}px ${px(0.06)}px; ` +
            `border-radius: ${px(0.07)}px; background-color: rgba(23,26,31,0.78);`);
        this.status.set_style(`margin-top: ${px(0.02)}px; font-size: ${px(0.05)}px; color: rgba(255,255,255,0.6);`);
        for (let c of this.columns) {
            c.box.set_style(`width: ${px(0.44)}px;`);
            c.head.set_style(`font-size: ${px(0.06)}px; font-weight: bold; color: rgba(255,255,255,0.7);`);
            c.body.set_style(`font-size: ${px(0.062)}px; color: #ffffff;`);
        }
        this._render();
    }

    _showList() {
        this.panel.visible = this.pinned || this.actor.hover;
    }

    _loadCache() {
        try {
            let file = Gio.File.new_for_path(this.cachePath);
            if (!file.query_exists(null)) return;
            this.text = ByteArray.toString(file.load_contents(null)[1]);
            this.data = Schedule.parseSchedule(this.text, this._group());
            let info = file.query_info("time::modified", Gio.FileQueryInfoFlags.NONE, null);
            this.loadedAt = info.get_attribute_uint64("time::modified") * 1000;
        } catch (e) {
            global.logError("blackout-ring: " + e);
        }
    }

    // Кэш нужен, чтобы график был виден и без интернета: при отключении света роутер тоже молчит
    _saveCache() {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this.cachePath), 0o700);
            GLib.file_set_contents(this.cachePath, this.text);
        } catch (e) {
            global.logError("blackout-ring: " + e);
        }
    }

    _group() {
        return this.group.trim();
    }

    _parse() {
        this.data = this.text ? Schedule.parseSchedule(this.text, this._group()) : null;
        this._render();
    }

    _tick() {
        // после ошибки повторяем раз в минуту
        let wait = this.fresh ? this.interval * 60000 : 60000;
        if (Date.now() - this.requestedAt >= wait) this._refresh();
        this._render();
        return GLib.SOURCE_CONTINUE;
    }

    _refresh() {
        if (this.cancellable) return;
        this.requestedAt = Date.now();
        let cancellable = this.cancellable = new Gio.Cancellable();
        let message = Soup.Message.new("GET", URL);
        this.session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
            let text = null;
            try {
                let bytes = session.send_and_read_finish(res);
                if (message.get_status() === 200) text = ByteArray.toString(ByteArray.fromGBytes(bytes));
            } catch (e) {
                if (!cancellable.is_cancelled()) global.log("blackout-ring: " + e);
            }
            if (cancellable.is_cancelled()) return;
            this.cancellable = null;
            let data = text ? Schedule.parseSchedule(text, this._group()) : null;
            this.fresh = data !== null;
            if (data) {
                this.text = text;
                this.data = data;
                this.loadedAt = Date.now();
                this._saveCache();
            }
            this._render();
        });
    }

    _render() {
        let now = Date.now();
        let state = Schedule.currentState(this.data, now);
        let clock = ms => GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000)).format("%H:%M");
        let color = "#ffffff";
        if (state) {
            color = state.off ? "#f26d6d" : "#58d695";
            this.title.set_text(state.off ? "Света нет" : "Свет есть");
            this.until.set_text("до " + clock(state.until));
            this.left.set_text(state.exact ? "ещё " + Schedule.formatLeft(state.until - now) : "дальше неизвестно");
        } else if (!this._group()) {
            this.title.set_text("Нет очереди");
            this.until.set_text("—");
            this.left.set_text("укажите в настройках");
        } else {
            let today = Schedule.dayOf(this.data, now, 0);
            let emergency = today && today.status === "EmergencyShutdowns";
            this.title.set_text(emergency ? "Экстренные" : this.cancellable && !this.data ? "Загрузка" : "Нет графика");
            this.until.set_text("—");
            this.left.set_text(emergency ? "график не действует" : "");
        }
        this.title.set_style(`font-size: ${Math.round(this.size * 0.085)}px; font-weight: bold; color: ${color};`);

        this.columns.forEach((c, i) => {
            c.body.set_text(Schedule.describeDay(Schedule.dayOf(this.data, now, i)).join("\n"));
        });

        let stamp = GLib.DateTime.new_from_unix_local(Math.floor(this.loadedAt / 1000));
        this.status.set_text(!this.data ? `Нет данных, очередь ${this._group()}`
            : this.fresh ? `Очередь ${this._group()}, проверено ${stamp.format("%H:%M")}`
            : `Нет связи, данные от ${stamp.format("%d.%m %H:%M")}`);
        this.area.queue_repaint();
    }

    // Круглые сутки: полночь сверху, полдень снизу
    _draw(area) {
        let cr = area.get_context();
        let [w, h] = area.get_surface_size();
        let side = Math.min(w, h);
        cr.translate(w / 2, h / 2);
        cr.scale(side, side);
        let angle = minutes => -Math.PI / 2 + Math.PI * 2 * minutes / 1440;

        cr.setSourceRGBA(0.09, 0.10, 0.12, 0.78);
        cr.arc(0, 0, 0.495, 0, Math.PI * 2);
        cr.fill();

        let now = new Date();
        let minute = now.getHours() * 60 + now.getMinutes();
        let today = Schedule.dayOf(this.data, now.getTime(), 0);
        let known = today && today.known;

        // прошедшая часть суток приглушена
        let arc = (from, to, [r, g, b]) => {
            for (let [a, z, alpha] of [[from, Math.min(to, minute), 0.35], [Math.max(from, minute), to, 1]]) {
                if (a >= z) continue;
                cr.setSourceRGBA(r, g, b, alpha);
                cr.arc(0, 0, 0.44, angle(a), angle(z));
                cr.stroke();
            }
        };
        cr.setLineWidth(0.06);
        cr.setLineCap(Cairo.LineCap.BUTT);
        if (known) {
            let at = 0;
            for (let s of today.off) {
                arc(at, s.start, GREEN);
                arc(s.start, s.end, RED);
                at = s.end;
            }
            arc(at, 1440, GREEN);
        } else {
            arc(0, 1440, GREY);
        }

        cr.selectFontFace("Sans", Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
        cr.setFontSize(0.055);
        for (let hour = 0; hour < 24; hour++) {
            let a = angle(hour * 60);
            let major = hour % 6 === 0;
            if (major) {
                let e = cr.textExtents(String(hour));
                cr.setSourceRGBA(1, 1, 1, 0.75);
                cr.moveTo(0.36 * Math.cos(a) - e.width / 2 - e.xBearing, 0.36 * Math.sin(a) - e.height / 2 - e.yBearing);
                cr.showText(String(hour));
                cr.newPath();
            } else {
                cr.setSourceRGBA(1, 1, 1, 0.35);
                cr.setLineWidth(0.006);
                cr.moveTo(0.385 * Math.cos(a), 0.385 * Math.sin(a));
                cr.lineTo(0.4 * Math.cos(a), 0.4 * Math.sin(a));
                cr.stroke();
            }
        }

        // стрелка «сейчас»
        let a = angle(minute);
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.setLineWidth(0.016);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.moveTo(0.4 * Math.cos(a), 0.4 * Math.sin(a));
        cr.lineTo(0.48 * Math.cos(a), 0.48 * Math.sin(a));
        cr.stroke();
        cr.$dispose();
    }

    on_desklet_clicked(event) {
        if (event.get_button() !== 1) return;
        this.pinned = !this.pinned;
        this._showList();
        this._refresh();
    }

    on_desklet_removed() {
        if (this.timer) Mainloop.source_remove(this.timer);
        this.timer = 0;
        if (this.cancellable) this.cancellable.cancel();
        this.settings.finalize();
    }
}

function main(metadata, deskletId) {
    return new BlackoutRing(metadata, deskletId);
}
