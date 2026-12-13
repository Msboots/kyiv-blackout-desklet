// Разбор графика YASNO. Без зависимостей от Cinnamon, чтобы можно было проверять отдельно.

const pad = n => String(n).padStart(2, "0");
const dayKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function parseSchedule(text, group) {
    let entry;
    try {
        entry = JSON.parse(text)[group];
    } catch (e) {
        return null;
    }
    if (!entry || !entry.today) return null;
    let days = {};
    for (let day of [entry.today, entry.tomorrow]) {
        if (!day || !day.date) continue;
        let slots = Array.isArray(day.slots) ? day.slots : [];
        days[day.date.slice(0, 10)] = {
            status: day.status,
            known: day.status === "ScheduleApplies" && slots.length > 0,
            off: mergeSlots(slots.filter(s => s.type !== "NotPlanned"))
        };
    }
    return { days, updated: Date.parse(entry.updatedOn) || 0 };
}

function mergeSlots(slots) {
    let result = [];
    for (let s of slots.slice().sort((a, b) => a.start - b.start)) {
        let last = result[result.length - 1];
        if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
        else result.push({ start: s.start, end: s.end });
    }
    return result;
}

function dayOf(data, now, shift) {
    let d = new Date(now);
    return (data && data.days[dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + shift))]) || null;
}

// Что сейчас и до какого времени. exact = false: дальше график ещё не опубликован,
// поэтому известно только «не раньше, чем до until».
function currentState(data, now) {
    let today = dayOf(data, now, 0);
    if (!today || !today.known) return null;
    let d = new Date(now);
    let at = minutes => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, minutes).getTime();
    let minute = d.getHours() * 60 + d.getMinutes();
    let intervals = today.off.map(s => ({ start: s.start, end: s.end }));
    let tomorrow = dayOf(data, now, 1);
    let horizon = 1440;
    if (tomorrow && tomorrow.known) {
        horizon = 2880;
        intervals = mergeSlots(intervals.concat(tomorrow.off.map(s => ({ start: s.start + 1440, end: s.end + 1440 }))));
    }
    let current = intervals.find(s => s.start <= minute && minute < s.end);
    let next = intervals.find(s => s.start > minute);
    let until = current ? current.end : next ? next.start : horizon;
    return { off: !!current, until: at(until), exact: until < horizon };
}

function formatMinutes(m) {
    return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

function formatLeft(ms) {
    let m = Math.max(1, Math.ceil(ms / 60000));
    let h = Math.floor(m / 60);
    return h ? `${h} ч ${pad(m % 60)} мин` : `${m} мин`;
}

// Строки со списком отключений на день
function describeDay(day) {
    if (day && day.status === "EmergencyShutdowns") return ["экстренные", "отключения"];
    if (!day || !day.known) return ["ещё нет"];
    if (!day.off.length) return ["без отключений"];
    return day.off.map(s => `${formatMinutes(s.start)} – ${formatMinutes(s.end)}`);
}

module.exports = { parseSchedule, dayOf, currentState, formatLeft, describeDay };
