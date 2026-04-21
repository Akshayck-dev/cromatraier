const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');

// --- IPC DATABASE SHIM ---
const db = {
    get: (sql, params, cb) => {
        if (typeof params === 'function') { cb = params; params = []; }
        ipcRenderer.invoke('db-get', sql, params).then(r => cb && cb(null, r)).catch(e => cb && cb(e));
    },
    all: (sql, params, cb) => {
        if (typeof params === 'function') { cb = params; params = []; }
        ipcRenderer.invoke('db-all', sql, params).then(r => cb && cb(null, r)).catch(e => cb && cb(e));
    },
    run: (sql, params, cb) => {
        if (typeof params === 'function') { cb = params; params = []; }
        ipcRenderer.invoke('db-run', sql, params).then(r => cb && cb.call(r, null)).catch(e => cb && cb(e));
    },
    exec: (sql, cb) => {
        ipcRenderer.invoke('db-exec', sql).then(r => cb && cb(null)).catch(e => cb && cb(e));
    },
    serialize: (cb) => cb()
};

// --- APP STATE ---
let orderItems = [];
let editingOrderId = null;
let revenueChart = null;

// --- INITIALIZATION ---
document.addEventListener('DOMContentLoaded', () => {
    initTabs();
    initDates();
    initMeasurements();
    switchMeasurementTab('shirt');
    loadDashboardStats();
    loadDeliveries();
    showTab('dashboard');
});

function initMeasurements() {
    // Real-time validation listeners
    // Use the measurements container to narrow down to measurement fields only
    const inputs = document.querySelectorAll(".measurements input, .measurements select");
    
    inputs.forEach(el => {
        el.addEventListener("input", () => {
            highlightMissing();
            updateStatus();
        });
        // Also listen for change on selects
        el.addEventListener("change", () => {
            highlightMissing();
            updateStatus();
        });
    });

    // Phone search listener
    const phoneInput = document.getElementById('phone');
    if (phoneInput) {
        phoneInput.addEventListener('blur', () => {
            const phone = phoneInput.value.trim();
            if (phone) searchData(phone);
        });
    }
}

// --- MEASUREMENT LOGIC (Dual-Table System) ---

function loadMeasurements(customerId) {
    let shirt = undefined;
    let pant = undefined;

    const done = () => {
        // Only update UI once both calls have responded
        if (shirt !== undefined && pant !== undefined) {
            clearMeasurementUI();
            if (shirt) fillFields(shirt);
            if (pant) fillFields(pant);
            highlightMissing();
            updateStatus();
            showStatus("Customer Measurements Loaded", "📏");
        }
    };

    db.get(`SELECT * FROM shirt_measurements WHERE customer_id = ?`, [customerId], (err, s) => {
        shirt = s || null;
        done();
    });

    db.get(`SELECT * FROM pant_measurements WHERE customer_id = ?`, [customerId], (err, p) => {
        pant = p || null;
        done();
    });
}

function fillFields(data) {
    if (!data) return;
    Object.keys(data).forEach(key => {
        const el = document.getElementById(key);
        if (el) el.value = data[key] || "";
    });
}

function clearMeasurementUI() {
    const fields = document.querySelectorAll(".measurements input, .measurements select, .measurements textarea");
    fields.forEach(el => {
        el.value = "";
        el.classList.remove("missing");
    });
    // Reset to Shirt section
    document.getElementById("measurementType").value = "shirt";
    toggleMeasurementType();
}

function toggleMeasurementType() {
    const type = document.getElementById("measurementType").value;
    const shirt = document.getElementById("shirtSection");
    const pant = document.getElementById("pantSection");

    if (shirt) shirt.style.display = type === "shirt" ? "block" : "none";
    if (pant) pant.style.display = type === "pant" ? "block" : "none";
    
    updateStatus();
    highlightMissing();
}

function highlightMissing() {
    const type = document.getElementById("measurementType").value;
    const container = type === "shirt" ? document.getElementById("shirtSection") : document.getElementById("pantSection");
    if (!container) return;

    const fields = container.querySelectorAll("input, select");
    fields.forEach(el => {
        if (!el.value || el.value === "") {
            el.classList.add("missing");
        } else {
            el.classList.remove("missing");
        }
    });

    const notes = document.getElementById("notes");
    if (notes) notes.classList.remove("missing");
}

function updateStatus() {
    const type = document.getElementById("measurementType").value;
    const container = type === "shirt" ? document.getElementById("shirtSection") : document.getElementById("pantSection");
    if (!container) return;

    const fields = container.querySelectorAll("input, select");
    let missing = 0;
    fields.forEach(f => { if (!f.value) missing++; });

    const statusEl = document.getElementById("measurementStatus");
    if (statusEl) {
        statusEl.innerHTML = missing > 0 
            ? `⚠️ <span style="color: #ff4d4f;">${missing} fields remaining for ${type}</span>`
            : `✅ <span style="color: #52c41a;">All ${type} fields complete</span>`;
    }
}

function collectMeasurements() {
    const data = {};
    const fields = document.querySelectorAll(".measurements input, .measurements select, .measurements textarea");
    fields.forEach(el => {
        if (el.id) data[el.id] = el.value;
    });
    return data;
}

function saveMeasurementsAtomic(customerId, callback) {
    const m = collectMeasurements();
    
    // SHIRT UPSERT - Covers all new dynamic fields
    const shirtSql = `
        INSERT INTO shirt_measurements (
            customer_id, length, chest, hip, seat, shoulder, 
            sleeve_height, bicep_round, cuff_round_finish, neck, cuff_height, 
            fit_style, front_patti_style, shirt_bottom_type
        )
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(customer_id) DO UPDATE SET
            length=excluded.length, chest=excluded.chest, hip=excluded.hip, seat=excluded.seat,
            shoulder=excluded.shoulder, sleeve_height=excluded.sleeve_height, bicep_round=excluded.bicep_round,
            cuff_round_finish=excluded.cuff_round_finish, neck=excluded.neck, cuff_height=excluded.cuff_height,
            fit_style=excluded.fit_style, front_patti_style=excluded.front_patti_style, 
            shirt_bottom_type=excluded.shirt_bottom_type, updated_at=CURRENT_TIMESTAMP
    `;
    const shirtParams = [
        customerId, m.length, m.chest, m.hip, m.seat, m.shoulder, 
        m.sleeve_height, m.bicep_round, m.cuff_round_finish, m.neck, m.cuff_height, 
        m.fit_style, m.front_patti_style, m.shirt_bottom_type
    ];

    // PANT UPSERT - Covers all new dynamic fields
    const pantSql = `
        INSERT INTO pant_measurements (
            customer_id, height, waist, seat_pant, thigh, knee_loose, bottom_loose, 
            zip_length, in_seam, pant_type, pocket_type, back_pocket, 
            mobile_pocket, watch_pocket
        )
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(customer_id) DO UPDATE SET
            height=excluded.height, waist=excluded.waist, seat_pant=excluded.seat_pant, 
            thigh=excluded.thigh, knee_loose=excluded.knee_loose, bottom_loose=excluded.bottom_loose,
            zip_length=excluded.zip_length, in_seam=excluded.in_seam,
            pant_type=excluded.pant_type, pocket_type=excluded.pocket_type,
            back_pocket=excluded.back_pocket, mobile_pocket=excluded.mobile_pocket,
            watch_pocket=excluded.watch_pocket, updated_at=CURRENT_TIMESTAMP
    `;
    const pantParams = [
        customerId, m.height, m.waist, m.seat_pant, m.thigh, m.knee_loose, m.bottom_loose, 
        m.zip_length, m.in_seam, m.pant_type, m.pocket_type, m.back_pocket, 
        m.mobile_pocket, m.watch_pocket
    ];

    db.serialize(() => {
        db.run(shirtSql, shirtParams, (err) => {
            if (err) {
                console.error("Shirt save error:", err);
                return callback && callback(err);
            }
            db.run(pantSql, pantParams, (err) => {
                if (err) console.error("Pant save error:", err);
                if (callback) callback(err);
            });
        });
    });
}

function initTabs() {
    const navItems = document.querySelectorAll('.nav-item');
    navItems.forEach(item => {
        item.addEventListener('click', () => {
            const tabId = item.getAttribute('data-tab');
            showTab(tabId);
        });
    });
}

function showTab(tabId) {
    try {
        // Nav active state
        document.querySelectorAll('.nav-item').forEach(i => i.classList.remove('active'));
        const navItem = document.querySelector(`[data-tab="${tabId}"]`);
        if (navItem) navItem.classList.add('active');

        // Tab visibility
        document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
        const tabContent = document.getElementById(`tab-${tabId}`);
        if (tabContent) tabContent.classList.add('active');

        // Load data for specific tabs
        if (tabId === 'dashboard') loadDashboardStats();
        if (tabId === 'orders') loadHistory();
        if (tabId === 'customers') loadCustomers();
        if (tabId === 'settings') loadBackupList();
    } catch (e) {
        console.error("Tab switch failed:", e);
    }
}

function initDates() {
    const today = new Date().toISOString().split('T')[0];
    document.getElementById('givenDate').value = today;
    document.getElementById('deliveryDate').value = today;
    document.getElementById('deliveryFilter').value = today;
}

// --- DASHBOARD ---
async function loadDashboardStats() {
    db.get("SELECT COUNT(*) as count FROM orders", (err, row) => {
        if (!err) document.getElementById('stat-total-orders').innerText = row.count;
    });
    
    db.get("SELECT SUM(total) as revenue FROM orders", (err, row) => {
        if (!err) document.getElementById('totalRevenue').innerText = `₹ ${row.revenue || 0}`;
    });

    const today = new Date().toISOString().split('T')[0];
    
    db.get("SELECT COUNT(*) as count FROM orders WHERE delivery_date = ?", [today], (err, row) => {
        if (!err) document.getElementById('stat-today-deliveries').innerText = row.count;
    });

    db.get("SELECT COUNT(*) as count FROM orders WHERE delivery_date < ? AND status != 'DELIVERED'", [today], (err, row) => {
        if (!err) document.getElementById('stat-overdue-orders').innerText = row.count;
    });

    loadOverdueAlerts(today);

    // Chart Data (Last 7 Days)
    db.all(`
        SELECT delivery_date as date, SUM(total) as daily_total 
        FROM orders 
        WHERE delivery_date >= date('now', '-7 days')
        GROUP BY delivery_date
        ORDER BY delivery_date ASC
    `, (err, rows) => {
        if (!err) updateRevenueChart(rows);
    });
}

function updateRevenueChart(data) {
    const canvas = document.getElementById('revenueChart');
    if (!canvas || typeof Chart === 'undefined') return;
    const ctx = canvas.getContext('2d');
    const labels = data.map(d => d.date);
    const totals = data.map(d => d.daily_total);

    if (revenueChart) revenueChart.destroy();

    revenueChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: labels,
            datasets: [{
                label: 'Daily Revenue (₹)',
                data: totals,
                borderColor: '#4d88ff',
                backgroundColor: 'rgba(77, 136, 255, 0.1)',
                borderWidth: 3,
                tension: 0.4,
                fill: true,
                pointBackgroundColor: '#4d88ff',
                pointRadius: 4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                y: { beginAtZero: true, grid: { color: 'rgba(0,0,0,0.05)' } },
                x: { grid: { display: false } }
            }
        }
    });
}

function loadOverdueAlerts(today) {
    const alertList = document.getElementById('overdueAlerts');
    if (!alertList) return;

    db.all(`
        SELECT o.*, c.name FROM orders o 
        JOIN customers c ON o.customer_id = c.id 
        WHERE o.delivery_date < ? AND (o.status IS NULL OR o.status != 'DELIVERED')
        ORDER BY o.delivery_date ASC LIMIT 3
    `, [today], (err, rows) => {
        if (!err && rows && rows.length > 0) {
            alertList.innerHTML = `
                <div style="font-weight: 800; font-size: 14px; color: #b91c1c; margin-bottom: 12px; display: flex; align-items: center; justify-content: space-between; width: 100%;">
                    <div style="display: flex; align-items: center; gap: 8px;"><span>🚨</span> CRITICAL OVERDUE ALERTS</div>
                    <a href="javascript:void(0)" onclick="viewAllOverdue()" style="color: #ef4444; font-size: 11px; font-weight: 800; text-decoration: underline;">VIEW ALL</a>
                </div>
                ${rows.map(r => `
                    <div class="overdue-alert-card fade-in">
                        <div class="info">
                            <h4>${r.name} - ${r.bill_number}</h4>
                            <p>Scheduled for: ${r.delivery_date} (Overdue)</p>
                        </div>
                        <button class="primary" style="background: #ef4444; height: 32px; font-size: 11px; font-weight: 800; padding: 0 16px; border: none; border-radius: 6px; cursor: pointer; color: white;" onclick="editOrder(${r.id})">
                             HANDLE NOW
                        </button>
                    </div>
                `).join('')}
            `;
        } else {
            alertList.innerHTML = '';
        }
    });
}

function loadDeliveries() {
    const date = document.getElementById('deliveryFilter').value;
    const list = document.getElementById('deliveryList');
    
    db.all("SELECT o.*, c.name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.delivery_date = ?", [date], (err, rows) => {
        if (err || !rows.length) {
            list.innerHTML = '<p style="color: grey; font-size: 13px;">No deliveries scheduled for this date.</p>';
            return;
        }
        list.innerHTML = rows.map(r => `
            <div class="stat-card" style="padding: 16px;">
                <div style="font-weight:600; font-size: 14px;">${r.name}</div>
                <div style="font-size: 12px; color: grey;">Bill: ${r.bill_number}</div>
                <div style="font-size: 13px; margin-top: 8px; color: ${r.balance > 0 ? 'var(--danger)' : 'var(--success)'}; font-weight: 700;">
                    Balance: ₹ ${r.balance}
                </div>
            </div>
        `).join('');
    });
}

// --- NEW ORDER LOGIC ---
function addItem() {
    const type = document.getElementById('itemType').value;
    const qty = parseInt(document.getElementById('qty').value) || 1;
    const price = parseFloat(document.getElementById('price').value) || 0;

    if (isNaN(qty) || isNaN(price) || price <= 0) return;

    orderItems.push({ type, qty, price, total: qty * price });
    renderOrderItems();
    
    // Reset inputs but keep focus
    document.getElementById('qty').value = 1;
    document.getElementById('price').value = 0;
    document.getElementById('itemType').focus();
}

function renderOrderItems() {
    const tbody = document.getElementById('orderItemsBody');
    tbody.innerHTML = orderItems.map((item, i) => `
        <tr>
            <td>${item.type}</td>
            <td>${item.qty}</td>
            <td>₹ ${item.price}</td>
            <td>₹ ${item.total}</td>
            <td><button class="secondary" style="height: 28px; padding: 0 10px;" onclick="removeItem(${i})">Remove</button></td>
        </tr>
    `).join('');
    calculateBalance();
}

function removeItem(index) {
    orderItems.splice(index, 1);
    renderOrderItems();
}

function calculateBalance() {
    const total = orderItems.reduce((sum, item) => sum + item.total, 0);
    const advance = parseFloat(document.getElementById('advance').value) || 0;
    const balance = total - advance;

    const label = document.getElementById('balanceLabel');
    label.innerText = `₹ ${balance}`;
    label.style.color = balance > 0 ? 'var(--danger)' : 'var(--success)';
}

// --- SAVING (ATOMIC) ---
async function saveOrderFinal() {
    const billNumber = document.getElementById('billNumber').value.trim();
    if (!billNumber) return showStatus("Bill number is required!", "❌");
    if (orderItems.length === 0) return showStatus("Add at least one item!", "❌");

    // Status update
    showStatus(editingOrderId ? "Updating order..." : "Saving order...", "⏳");

    saveDataAtomic((err, orderId, customerId) => {
        if (err) {
            console.error(err);
            if (err.message && err.message.includes("UNIQUE")) return showStatus("Bill number already exists!", "❌");
            return showStatus("Failed to save order.", "❌");
        }

        // 2. Save Measurements Atomically into specialized tables using Customer ID
        saveMeasurementsAtomic(customerId, (mErr) => {
            if (mErr) {
                console.error("Measurement save error:", mErr);
                return showStatus("Order saved, but measurements failed!", "⚠️");
            }
            
            const msg = editingOrderId ? "✅ ORDER UPDATED SUCCESSFULLY" : "✨ NEW ORDER ADDED SUCCESSFULLY";
            showStatus(msg, "🚀");
            
            backupDB();
            resetForm();
            loadDashboardStats();
        });
    });
}

function saveDataAtomic(cb) {
    const name = document.getElementById('name').value.trim() || 'Walking Customer';
    const phone = document.getElementById('phone').value.trim();
    const bill = document.getElementById('billNumber').value.trim();
    const gDate = document.getElementById('givenDate').value;
    const dDate = document.getElementById('deliveryDate').value;
    const advance = parseFloat(document.getElementById('advance').value) || 0;
    const total = orderItems.reduce((sum, item) => sum + item.total, 0);

    db.serialize(() => {
        db.run("BEGIN TRANSACTION");

        // 1. Customer
        const now = new Date().toISOString();
        db.run("INSERT INTO customers (name, phone, created_at) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name", [name, phone, now], (err) => {
            if (err) return rollback(err);

            db.get("SELECT id FROM customers WHERE phone = ?", [phone], (err, customer) => {
                if (err || !customer) return rollback(err || new Error("Customer not found"));
                const cid = customer.id;

                const proceedToOrder = () => {
                    if (editingOrderId) {
                        // UPDATE EXISTING
                        db.run(`UPDATE orders SET bill_number=?, total=?, advance=?, balance=?, given_date=?, delivery_date=?, customer_id=? WHERE id=?`,
                            [bill, total, advance, total - advance, gDate, dDate, cid, editingOrderId], (err) => {
                                if (err) return rollback(err);
                                
                                // Reset items
                                db.run("DELETE FROM order_items WHERE order_id=?", [editingOrderId], (err) => {
                                    if (err) return rollback(err);
                                    insertItems(editingOrderId);
                                });
                            });
                    } else {
                        // NEW INSERT
                        db.run("INSERT INTO orders (customer_id, bill_number, total, advance, balance, given_date, delivery_date) VALUES (?, ?, ?, ?, ?, ?, ?)",
                            [cid, bill, total, advance, total - advance, gDate, dDate], function(err) {
                            if (err) return rollback(err);
                            insertItems(this.lastID);
                        });
                    }
                };

                const insertItems = (oid) => {
                    if (orderItems.length === 0) return db.run("COMMIT", cb);
                    let itemsSaved = 0;
                    orderItems.forEach(item => {
                        db.run("INSERT INTO order_items (order_id, item_type, quantity, price, amount) VALUES (?, ?, ?, ?, ?)",
                            [oid, item.type, item.qty, item.price, item.total], (err) => {
                            if (err) return rollback(err);
                            itemsSaved++;
                            if (itemsSaved === orderItems.length) {
                                db.run("COMMIT", (err) => cb(err, oid, cid));
                            }
                        });
                    });
                };

                proceedToOrder();
            });
        });

        function rollback(err) {
            db.run("ROLLBACK", () => cb(err));
        }
    });
}

function resetForm() {
    document.getElementById('billNumber').value = '';
    document.getElementById('phone').value = '';
    document.getElementById('name').value = '';
    document.getElementById('advance').value = 0;
    orderItems = [];
    editingOrderId = null; // Clear edit mode
    renderOrderItems();
    initDates();
    clearMeasurementUI();
    updateStatus();
    
    // UI reset
    const btn = document.querySelector('.primary');
    if (btn && btn.innerText.includes("UPDATE")) btn.innerText = "💾 SAVE ORDER";
    
    document.getElementById('billNumber').focus();
}

// --- DATA FETCHING ---
function searchData(phone) {
    db.get("SELECT * FROM customers WHERE phone = ?", [phone], (err, customer) => {
        if (!err && customer) {
            document.getElementById('name').value = customer.name;
            loadMeasurements(customer.id);
            showStatus("Customer Loaded", "👤");
        }
    });
}

// --- Legacy profiles removed ---

// --- SEARCH & EDIT ---
function searchOrders() {
    const q = (document.getElementById('orderSearch').value || "").toLowerCase();
    const isOverdueOnly = document.getElementById('overdueFilterToggle')?.checked;
    const today = new Date().toISOString().split('T')[0];

    let sql = `
        SELECT o.*, c.name FROM orders o 
        JOIN customers c ON o.customer_id = c.id 
        WHERE (LOWER(o.bill_number) LIKE ? OR LOWER(c.name) LIKE ? OR c.phone LIKE ?)
    `;
    let params = [`%${q}%`, `%${q}%`, `%${q}%` ];

    if (isOverdueOnly) {
        sql += " AND o.delivery_date < ? AND (o.status IS NULL OR o.status != 'DELIVERED')";
        params.push(today);
    }

    sql += " ORDER BY o.id DESC LIMIT 100";

    db.all(sql, params, (err, rows) => {
        if (!err) renderHistoryRows(rows);
    });
}

function searchCustomers() {
    const q = (document.getElementById('customerSearch').value || "").toLowerCase();
    db.all("SELECT * FROM customers WHERE LOWER(name) LIKE ? OR phone LIKE ?", [`%${q}%`, `%${q}%`], (err, rows) => {
        if (!err) renderCustomerRows(rows);
    });
}

function editOrder(oid) {
    db.get("SELECT o.*, c.name, c.phone FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.id = ?", [oid], (err, order) => {
        if (err || !order) return;

        // Populate Form
        document.getElementById('billNumber').value = order.bill_number;
        document.getElementById('phone').value = order.phone;
        document.getElementById('name').value = order.name;
        document.getElementById('givenDate').value = order.given_date;
        document.getElementById('deliveryDate').value = order.delivery_date;
        document.getElementById('advance').value = order.advance;

        // Load Items
        db.all("SELECT * FROM order_items WHERE order_id = ?", [oid], (err, items) => {
            orderItems = items.map(i => ({ type: i.item_type, qty: i.quantity, price: i.price, total: i.amount }));
            renderOrderItems();
        });

        // Load Measurements
        loadMeasurements(order.customer_id);

        // Switch Tab
        showTab('new-order');
        editingOrderId = oid;
        
        // Update Button
        document.querySelector('.primary').innerText = "🔄 UPDATE ORDER";
        window.scrollTo({ top: 0, behavior: 'smooth' });
        showStatus("Editing Order #" + order.bill_number, "✏️");
    });
}

window.viewAllOverdue = function() {
    const toggle = document.getElementById('overdueFilterToggle');
    if (toggle) toggle.checked = true;
    showTab('orders');
    loadHistory();
};

function loadHistory() {
    const isOverdueOnly = document.getElementById('overdueFilterToggle')?.checked;
    const today = new Date().toISOString().split('T')[0];
    
    let query = "SELECT o.*, c.name FROM orders o JOIN customers c ON o.customer_id = c.id";
    let params = [];

    if (isOverdueOnly) {
        query += " WHERE o.delivery_date < ? AND (o.status IS NULL OR o.status != 'DELIVERED')";
        params.push(today);
    }
    
    query += " ORDER BY o.id DESC LIMIT 100";

    db.all(query, params, (err, rows) => {
        if (!err) renderHistoryRows(rows);
    });
}

function renderHistoryRows(rows) {
    const tbody = document.getElementById('historyBody');
    const today = new Date().toISOString().split('T')[0];

    tbody.innerHTML = rows.map(r => {
        let rowClass = "";
        if (r.status !== 'DELIVERED') {
            if (r.delivery_date < today) rowClass = "overdue";
            else if (r.delivery_date === today) rowClass = "due-today";
        }

        return `
            <tr class="${rowClass}">
                <td>${r.bill_number}</td>
                <td>${r.name}</td>
                <td>${r.delivery_date}</td>
                <td>₹ ${r.total}</td>
                <td>${getStatusHTML(r.status)}</td>
                <td style="text-align: right; display: flex; gap: 5px; justify-content: flex-end;">
                    ${r.status !== 'DELIVERED' 
                        ? `<button class="primary" style="height: 28px; padding: 0 8px; background: #28a745; border: none;" onclick="openDeliveryModal(${r.id})">Submit</button>` 
                        : `<button class="secondary" style="height: 28px; padding: 0 8px;" onclick="openDeliveryModal(${r.id})">View</button>`
                    }
                    <button class="secondary" style="height: 28px; padding: 0 8px;" onclick="editOrder(${r.id})">Edit</button>
                    <button class="secondary" style="height: 28px; padding: 0 8px;" onclick="printBillFromData('${r.bill_number}')">Print</button>
                </td>
            </tr>
        `;
    }).join('');
}

function loadCustomers() {
    db.all("SELECT * FROM customers ORDER BY name ASC LIMIT 100", (err, rows) => {
        if (!err) renderCustomerRows(rows);
    });
}

function renderCustomerRows(rows) {
    const tbody = document.getElementById('customersBody');
    tbody.innerHTML = rows.map(r => `
        <tr>
            <td>${r.name}</td>
            <td>${r.phone}</td>
            <td>${formatDateTime(r.created_at)}</td>
            <td style="text-align: right;">
                <button class="secondary" style="height: 28px; padding: 0 8px;" onclick="document.getElementById('phone').value='${r.phone}'; searchData('${r.phone}'); showTab('new-order');">Use</button>
            </td>
        </tr>
    `).join('');
}

// --- DELIVERY & STATUS ---
let currentDeliveryOrderId = null;
let currentDeliveryOrder = null; // Store full order for printing

function getStatusHTML(status) {
    if (status === "DELIVERED") {
        return `<span style="color:#28a745; font-weight:700;">✅ Delivered</span>`;
    }
    return `<span style="color:#dc3545; font-weight:700;">🕙 Order Placed</span>`;
}

function openDeliveryModal(orderId) {
    db.get("SELECT o.*, c.name as customer_name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.id = ?", [orderId], (err, order) => {
        if (err || !order) return;
        currentDeliveryOrderId = orderId;
        currentDeliveryOrder = order;

        const balance = order.total - order.advance;
        const isDelivered = order.status === 'DELIVERED';

        document.getElementById('modalTitle').innerText = isDelivered ? "Order Details" : "Submit Delivery";
        document.getElementById('modalOrderInfo').innerHTML = `
            <p><span>Customer:</span> <b>${order.customer_name}</b></p>
            <p><span>Bill Number:</span> <b>${order.bill_number}</b></p>
            <hr style="margin: 10px 0; border: 0; border-top: 1px solid var(--border);">
            <p><span>Total Amount:</span> <span>₹ ${order.total}</span></p>
            <p><span>Advance Paid:</span> <span>₹ ${order.advance}</span></p>
            <p style="font-size: 16px; margin-top: 5px;"><span>Balance Due:</span> <b style="color:var(--danger);">₹ ${balance}</b></p>
            ${isDelivered ? `
                <hr style="margin: 10px 0; border: 0; border-top: 1px solid var(--border);">
                <p><span>Payment Mode:</span> <b>${order.payment_mode || 'N/A'}</b></p>
                <p><span>Final Paid:</span> <b style="color:var(--success);">₹ ${order.final_payment || 0}</b></p>
            ` : ''}
        `;

        const paymentSection = document.getElementById('paymentSection');
        const actionBtn = document.getElementById('modalActionBtn');

        if (isDelivered) {
            paymentSection.classList.add('hidden');
            actionBtn.innerText = "🖨️ Print Bill";
            actionBtn.onclick = () => { printBillA5(order); closeModal(); };
        } else {
            paymentSection.classList.remove('hidden');
            document.getElementById('finalPaymentAmount').value = balance;
            actionBtn.innerText = "✅ Confirm Delivery";
            actionBtn.onclick = submitDelivery;
        }

        document.getElementById('deliveryModal').classList.remove('hidden');
    });
}

function closeModal() {
    document.getElementById('deliveryModal').classList.add('hidden');
    currentDeliveryOrderId = null;
    currentDeliveryOrder = null;
}

function submitDelivery() {
    const mode = document.getElementById('paymentMode').value;
    const final = parseFloat(document.getElementById('finalPaymentAmount').value) || 0;

    db.run("UPDATE orders SET status = 'DELIVERED', payment_mode = ?, final_payment = ? WHERE id = ?", [mode, final, currentDeliveryOrderId], (err) => {
        if (!err) {
            showStatus("Order Delivered & Printing Bill...", "🖨️");
            
            // Trigger A5 Print with current data
            printBillA5(currentDeliveryOrder);

            closeModal();
            loadHistory();
            loadDashboardStats();
            loadDeliveries();
        }
    });
}

// --- A5 BILL PRINTING (RECEIPT STYLE) ---
function printBillA5(orderRef) {
    // If we only have an ID or bill_number, fetch the full record first to be safe
    const sql = orderRef.id ? 
        "SELECT o.*, c.name as customer_name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.id = ?" :
        "SELECT o.*, c.name as customer_name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.bill_number = ?";
    const param = orderRef.id || orderRef.bill_number;

    db.get(sql, [param], (err, order) => {
        if (err || !order) {
            console.error("Print fetch failed:", err);
            return showStatus("Could not fetch bill data", "❌");
        }

        db.all("SELECT * FROM order_items WHERE order_id = ?", [order.id], (err, items) => {
            if (err) return;

            const win = window.open('', '', 'width=800,height=600');
            const balance = order.total - order.advance;

            win.document.write(`
                <html>
                <head>
                    <title>Bill #${order.bill_number}</title>
                    <style>
                        @page { size: A5; margin: 10mm; }
                        body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 12px; color: #000; margin: 0; padding: 10px; }
                        .bill-container { border: 1px solid #000; padding: 15px; border-radius: 5px; }
                        h2 { text-align: center; margin: 0; font-size: 20px; text-transform: uppercase; letter-spacing: 1px; }
                        .shop-info { text-align: center; font-size: 11px; margin-bottom: 15px; border-bottom: 1px dashed #000; padding-bottom: 10px; }
                        .details-row { display: flex; justify-content: space-between; margin-bottom: 8px; }
                        table { width: 100%; border-collapse: collapse; margin: 15px 0; }
                        th, td { border: 1px solid #000; padding: 8px; text-align: left; }
                        th { background: #f0f0f0; }
                        .totals-section { margin-top: 10px; text-align: right; border-top: 1px solid #000; padding-top: 10px; }
                        .totals-section p { margin: 4px 0; font-size: 13px; }
                        .balance-row { font-weight: bold; font-size: 15px; text-decoration: underline; }
                        .footer { margin-top: 30px; display: flex; justify-content: space-between; align-items: flex-end; }
                        .sig-line { border-top: 1px solid #000; width: 120px; text-align: center; padding-top: 5px; font-size: 10px; }
                        .thank-you { text-align: center; width: 100%; margin-top: 20px; font-style: italic; }
                        @media print { body { padding: 0; } .bill-container { border: 1px solid #000; } }
                    </style>
                </head>
                <body>
                    <div class="bill-container">
                        <div style="display: flex; justify-content: space-between; align-items: flex-start;">
                            <div>
                                <p style="margin: 0; font-size: 10px; font-style: italic;">To make a difference....</p>
                                <h2 style="text-align: left; font-size: 24px; color: #000;">Croma</h2>
                                <p style="margin: 0; font-size: 14px; font-weight: bold; margin-top: -5px;">Cloths & Making</p>
                            </div>
                            <div class="shop-info" style="text-align: right; border-bottom: none; padding-bottom: 0;">
                                <b>PANTHEERANKAVE,<br>CALICUT - 19</b><br>
                                8086086373<br>
                                9539534774
                            </div>
                        </div>

                        <div class="details-row">
                            <span><b>Bill No:</b> ${order.bill_number}</span>
                            <span><b>Date:</b> ${new Date().toLocaleDateString('en-IN')}</span>
                        </div>

                        <div class="details-row">
                            <span><b>Customer:</b> ${order.customer_name}</span>
                            <span><b>Delivery Date:</b> ${order.delivery_date}</span>
                        </div>

                        <table>
                            <thead>
                                <tr>
                                    <th>Particulars</th>
                                    <th style="text-align:center;">Qty</th>
                                    <th style="text-align:right;">Amount</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${items.map(i => `
                                    <tr>
                                        <td>${i.item_type}</td>
                                        <td style="text-align:center;">${i.quantity}</td>
                                        <td style="text-align:right;">₹ ${i.amount}</td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>

                        <div class="totals-section">
                            <p>Total Amount: ₹ ${order.total || 0}</p>
                            <p>Advance Paid: ₹ ${order.advance || 0}</p>
                            <p class="balance-row">Balance Due: ₹ ${(order.total || 0) - (order.advance || 0)}</p>
                        </div>

                        <div class="footer">
                            <div style="font-size: 9px; line-height: 1.2;">
                                <b>Receiver's Signature</b><br>
                                Please bring order form. Take delivery within 3 months.<br>
                                Delivery time after 6 pm. Sunday Holiday
                            </div>
                            <div class="sig-line">Authorized Signatory</div>
                        </div>
                    </div>

                    <script>
                        window.onload = function() {
                            // Give a small delay for any CSS/images to settle
                            setTimeout(() => {
                                window.print();
                            }, 500);
                        }
                        window.onafterprint = function() {
                            window.close();
                        }
                    </script>
                </body>
                </html>
            `);
            win.document.close();
        });
    });
}

// --- PROFESSIONAL PRINTING ---
function printBillFromData(billNumber) {
    db.get("SELECT o.*, c.name as customer_name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE o.bill_number = ?", [billNumber], (err, order) => {
        if (err || !order) return showStatus("Bill not found", "❌");

        db.all("SELECT * FROM order_items WHERE order_id = ?", [order.id], (err, items) => {
            if (err) return;

            const printWindow = window.open('', '', 'width=800,height=600');
            printWindow.document.write(`
                <html>
                <head>
                    <title>Bill #${order.bill_number}</title>
                    <style>
                        body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; padding: 40px; color: #333; }
                        .header { text-align: center; margin-bottom: 30px; border-bottom: 2px solid #333; padding-bottom: 10px; }
                        .header h1 { margin: 0; font-size: 28px; letter-spacing: 2px; }
                        .header p { margin: 5px 0; font-size: 14px; color: #666; }
                        .info { display: flex; justify-content: space-between; margin-bottom: 30px; font-size: 15px; }
                        table { width: 100%; border-collapse: collapse; margin-bottom: 30px; }
                        th, td { border: 1px solid #ddd; padding: 12px; text-align: left; }
                        th { background-color: #f8f9fa; font-weight: bold; }
                        .totals { float: right; width: 250px; }
                        .totals div { display: flex; justify-content: space-between; padding: 5px 0; font-size: 16px; }
                        .grand-total { font-weight: bold; border-top: 2px solid #333; margin-top: 10px; padding-top: 10px; font-size: 18px !important; }
                        .footer { margin-top: 100px; text-align: center; font-size: 12px; color: #888; border-top: 1px solid #eee; padding-top: 10px; }
                    </style>
                </head>
                <body>
                    <div class="header">
                        <h1>CRMA TAILORS</h1>
                        <p>Specialist in Gents & Ladies Wear</p>
                    </div>
                    <div class="info">
                        <div>
                            <b>Bill No:</b> ${order.bill_number}<br>
                            <b>Customer:</b> ${order.customer_name}
                        </div>
                        <div style="text-align: right;">
                            <b>Date:</b> ${order.given_date}<br>
                            <b>Delivery:</b> ${order.delivery_date}
                        </div>
                    </div>
                    <table>
                        <thead>
                            <tr>
                                <th>Item Type</th>
                                <th style="text-align:center;">Qty</th>
                                <th style="text-align:right;">Price</th>
                                <th style="text-align:right;">Total</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${items.map(i => `
                                <tr>
                                    <td>${i.item_type}</td>
                                    <td style="text-align:center;">${i.quantity}</td>
                                    <td style="text-align:right;">₹ ${i.price}</td>
                                    <td style="text-align:right;">₹ ${i.amount}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <div class="totals">
                        <div><span>Total Amount:</span> <span>₹ ${order.total}</span></div>
                        <div><span>Advance Paid:</span> <span>₹ ${order.advance}</span></div>
                        <div class="grand-total"><span>Balance Due:</span> <span>₹ ${order.total - order.advance}</span></div>
                    </div>
                    <div style="clear: both;"></div>
                    <div class="footer">
                        Thank you for your business! <br>
                        Visit again for the best tailoring experience.
                    </div>
                    <script>
                        window.onload = function() {
                            setTimeout(() => {
                                window.print();
                            }, 300);
                        }
                        window.onafterprint = function() {
                            window.close();
                        }
                    </script>
                </body>
                </html>
            `);
            printWindow.document.close();
        });
    });
}

// --- UTILS ---
function showStatus(msg, icon) {
    const overlay = document.getElementById('statusOverlay');
    document.getElementById('statusMessage').innerText = msg;
    document.getElementById('statusIcon').innerText = icon;
    overlay.classList.remove('hidden');
    setTimeout(() => overlay.classList.add('hidden'), 3000);
}

function formatDateTime(dateString) {
    if (!dateString) return "N/A";
    
    // Support both SQL format (no T) and ISO format
    const d = new Date(dateString.replace(" ", "T")); 
    if (isNaN(d.getTime())) return "Invalid Date";

    const now = new Date();
    
    // Relative labels
    const isToday = now.toDateString() === d.toDateString();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const isYesterday = yesterday.toDateString() === d.toDateString();

    const timeStr = d.toLocaleString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });

    if (isToday) return `<span style="color:var(--primary); font-weight:600;">Today</span>, ${timeStr}`;
    if (isYesterday) return `<span style="color:var(--text-secondary);">Yesterday</span>, ${timeStr}`;

    return d.toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true
    });
}

function exportCSV(type) {
    const sql = type === 'customers' ? "SELECT * FROM customers" : "SELECT o.*, c.name as customer_name FROM orders o JOIN customers c ON o.customer_id = c.id";
    
    db.all(sql, (err, rows) => {
        if (err || !rows.length) return showStatus("No data to export", "❌");

        const headers = Object.keys(rows[0]).join(",");
        const content = rows.map(r => Object.values(r).map(v => `"${v}"`).join(",")).join("\n");
        const csv = headers + "\n" + content;

        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `tailor_${type}_${new Date().toISOString().split('T')[0]}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showStatus("Data Exported!", "📊");
    });
}

// --- AUTO BACKUP SYSTEM ---
const backupDir = path.join(os.homedir(), "Documents", "TailorBackup");

function ensureBackupDir() {
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }
}

function backupDB() {
    try {
        ensureBackupDir();
        const today = new Date().toISOString().split("T")[0];
        const backupFile = path.join(backupDir, `backup_${today}.db`).replace(/\\/g, '/');

        // Avoid duplicate backup same day
        if (fs.existsSync(backupFile)) {
            console.log("Backup already exists for today");
            return;
        }

        // SQLite VACUUM INTO is the cleanest way to clone a live DB
        db.exec(`VACUUM INTO '${backupFile}'`, (err) => {
            if (err) {
                console.error("Backup failed:", err);
            } else {
                console.log("Backup successful:", backupFile);
                cleanOldBackups();
            }
        });
    } catch (err) {
        console.error("Backup error:", err);
    }
}

function cleanOldBackups() {
    try {
        const files = fs.readdirSync(backupDir)
            .filter(f => f.startsWith("backup_") && f.endsWith(".db"))
            .sort()
            .reverse();

        const oldFiles = files.slice(7); // Keep 7 days
        oldFiles.forEach(file => {
            const filePath = path.join(backupDir, file);
            fs.unlinkSync(filePath);
            console.log("Deleted old backup:", file);
        });
    } catch (err) {
        console.error("Cleanup error:", err);
    }
}

// --- RESTORE SYSTEM ---
function loadBackupList() {
    const list = document.getElementById("backupList");
    if (!list) return;

    try {
        ensureBackupDir();
        const files = fs.readdirSync(backupDir)
            .filter(f => f.startsWith("backup_") && f.endsWith(".db"))
            .sort()
            .reverse();

        if (files.length === 0) {
            list.innerHTML = `<div style="text-align: center; padding: 20px; color: var(--text-secondary);">No backups found in Documents/TailorBackup</div>`;
            return;
        }

        list.innerHTML = files.map(file => {
            const stats = fs.statSync(path.join(backupDir, file));
            const dateStr = stats.mtime.toLocaleString("en-IN", { 
                day: '2-digit', month: 'short', year: 'numeric', 
                hour: '2-digit', minute: '2-digit', hour12: true 
            });

            return `
                <div class="backup-item fade-in">
                    <div class="file-info">
                        <span class="file-name">📦 ${file}</span>
                        <span class="file-date">Saved on ${dateStr}</span>
                    </div>
                    <button class="secondary" style="height:32px; font-size:12px;" onclick="window.restoreBackup('${file}')">⏪ Restore</button>
                </div>
            `;
        }).join('');
    } catch (err) {
        console.error("Failed to load backups:", err);
        list.innerHTML = `<div style="color: var(--danger); padding: 20px;">Error reading backups directory.</div>`;
    }
}

async function restoreBackup(fileName) {
    const backupPath = path.join(backupDir, fileName);
    
    const confirmRestore = confirm(
        "⚠️ CAUTION: RESTORE DATA\n\n" +
        "This will permanently overwrite your current shop data with the selected backup.\n\n" +
        "ARE YOU ABSOLUTELY SURE?"
    );

    if (!confirmRestore) return;

    showStatus("Restoring data...", "⏳");

    try {
        await ipcRenderer.invoke('db-restore', backupPath);
        // Note: The main process will reload/relaunch the app.
    } catch (err) {
        console.error("RESTORATION FAILED:", err);
        showStatus("Restore failed! Check console.", "❌");
        alert("CRITICAL ERROR: Could not restore database.");
    }
}

function confirmFactoryReset() {
    const confirmReset = confirm("⚠️ FACTORY RESET\n\nThis will DELETE ALL DATA and start fresh. This CANNOT be undone.\n\nType 'RESET' in your mind then click OK if you are sure.");
    if (confirmReset) {
        alert("Please contact support or manually delete database.db for factory reset protection.");
    }
}

// Global exposure
window.addItem = addItem;
window.removeItem = removeItem;
window.saveOrderFinal = saveOrderFinal;
window.loadDeliveries = loadDeliveries;
window.exportCSV = exportCSV;
window.loadBackupList = loadBackupList;
window.restoreBackup = restoreBackup;
window.switchMeasurementTab = switchMeasurementTab;
window.confirmFactoryReset = confirmFactoryReset;
