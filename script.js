// Updated POS script with fixes for add-customer/add-item/add-to-cart and quantity handling
$(function () {
  // =================== IndexedDB Setup ===================
  let db;
  const DB_NAME = "POS_DB";
  const DB_VERSION = 5; // bump if you change structure later
  const request = indexedDB.open(DB_NAME, DB_VERSION);

  request.onupgradeneeded = function (e) {
    db = e.target.result;
    if (!db.objectStoreNames.contains("inventory")) {
      const inventoryStore = db.createObjectStore("inventory", { keyPath: "id" });
      inventoryStore.createIndex("name", "name", { unique: false });
    }
    if (!db.objectStoreNames.contains("customers")) {
      const customerStore = db.createObjectStore("customers", { keyPath: "phone" });
      customerStore.createIndex("name", "name", { unique: false });
    }
    if (!db.objectStoreNames.contains("invoices")) {
      const invoiceStore = db.createObjectStore("invoices", { keyPath: "invoiceNo" });
      invoiceStore.createIndex("customerPhone", "customerNumber", { unique: false });
      invoiceStore.createIndex("date", "createdAt", { unique: false });
    }
  };

  request.onsuccess = function (e) {
    db = e.target.result;
    initializeApp();
  };

  request.onerror = function (e) {
    console.error("DB open error", e);
    alert("Could not open DB. Refresh page.");
  };

  // =================== Helpers / Utils ===================
  function normalizePhone(phone) {
    if (!phone) return "";
    return String(phone).replace(/\D/g, "");
  }

  function promisifyRequest(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAllFrom(storeName) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // Dedupe customers: read all, merge by normalized phone, rewrite store
  async function dedupeCustomers() {
    if (!db) return;
    try {
      const all = await getAllFrom("customers");
      const map = {};
      all.forEach(c => {
        const norm = normalizePhone(c.phone);
        if (!norm) return;
        if (!map[norm]) {
          map[norm] = {
            name: c.name || "",
            phone: norm,
            currentDue: Number(c.currentDue || 0),
            lastPurchase: c.lastPurchase ? new Date(c.lastPurchase) : null,
            totalPurchases: Number(c.totalPurchases || 0)
          };
        } else {
          const m = map[norm];
          if (!m.name && c.name) m.name = c.name;
          m.currentDue = (m.currentDue || 0) + (Number(c.currentDue) || 0);
          m.totalPurchases = (m.totalPurchases || 0) + (Number(c.totalPurchases) || 0);
          if (c.lastPurchase) {
            const lp = new Date(c.lastPurchase);
            if (!m.lastPurchase || lp > m.lastPurchase) m.lastPurchase = lp;
          }
        }
      });

      // rewrite store atomically
      await new Promise((resolve, reject) => {
        const tx = db.transaction("customers", "readwrite");
        const store = tx.objectStore("customers");
        const clearReq = store.clear();
        clearReq.onsuccess = () => {
          const entries = Object.values(map);
          entries.forEach(rec => store.put(rec));
        };
        clearReq.onerror = () => reject(clearReq.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => {
          console.error("Dedupe transaction error", tx.error);
          resolve(); // don't block startup
        };
      });
    } catch (err) {
      console.error("Dedupe failed", err);
    }
  }

  // =================== App State ===================
  let items = [];
  let customerName = "";
  let customerNumber = "";
  let prevDues = 0;
  let amountPaid = 0;
  let addStamp = false;
  let currentEditingInvoice = null;

  // =================== Initialization ===================
  async function initializeApp() {
    await dedupeCustomers();
    loadFromLocalStorage();
    loadInventory();
    loadInventoryTable();
    loadCustomersTable();
    loadInvoicesTable();
    setupEventListeners();
    updateTotalAmt();
  }

  function setupEventListeners() {
    $("#item-form").on("submit", addItemToCart);
    $("#cart-table").on("click", ".btn-danger", removeItemFromCart);
    $("#generate-invoice").on("click", generateInvoice);
    $("#generate-whatsapp").on("click", generateWhatsAppBill);
    $("#clear-button").on("click", clearAllInputs);
    $("#stamp-button").on("click", toggleStamp);
    $("#cancel-edit").on("click", cancelEdit);

    $("#customer-name").on("input", function () {
      customerName = $(this).val();
      saveToLocalStorage();
    });
    $("#customer-number").on("input", function () {
      customerNumber = $(this).val();
      saveToLocalStorage();
    });
    $("#prev-dues").on("input", function () {
      prevDues = parseFloat($(this).val()) || 0;
      $("#prev-dues-display").text("₹" + prevDues.toFixed(2));
      saveToLocalStorage();
      updateTotalAmt();
    });
    $("#amount-paid").on("input", function () {
      amountPaid = parseFloat($(this).val()) || 0;
      saveToLocalStorage();
      updateCurrentDue();
    });

    $("#inventory-select").on("change", function () {
      const id = $(this).val();
      if (!id) return;
      const tx = db.transaction("inventory", "readonly");
      tx.objectStore("inventory").get(id).onsuccess = e => {
        const it = e.target.result;
        if (it) {
          $("#item-name").val(it.name);
          $("#item-price").val(it.price);
          $("#item-qty").val(1).focus();
        }
      };
    });

    $("#add-inventory-form").on("submit", addInventoryItem);
    $("#edit-inventory-form").on("submit", saveInventoryEdit);

    $("#add-customer-form").on("submit", addCustomerItem);
    $("#edit-customer-form").on("submit", saveCustomerEdit);

    $("#search-customer-btn").on("click", function (e) {
      e.preventDefault();
      searchCustomer();
    });
  }

  // =================== Local Storage ===================
  function loadFromLocalStorage() {
    const rawItems = JSON.parse(localStorage.getItem("items")) || [];
    // normalize items so qty and price are numbers
    items = (rawItems || []).map(it => ({
      id: it.id ?? null,
      name: it.name ?? "",
      price: Number(it.price) || 0,
      qty: Number(it.qty) || 0
    }));
    customerName = localStorage.getItem("customerName") || "";
    customerNumber = localStorage.getItem("customerNumber") || "";
    prevDues = parseFloat(localStorage.getItem("prevDues")) || 0;
    amountPaid = parseFloat(localStorage.getItem("amountPaid")) || 0;

    $("#customer-name").val(customerName);
    $("#customer-number").val(customerNumber);
    $("#prev-dues").val(prevDues);
    $("#amount-paid").val(amountPaid);
    $("#prev-dues-display").text("₹" + prevDues.toFixed(2));
    renderCart();
    updateTotalCost();
    updateTotalQty();
    updateTotalAmt();
  }

  function saveToLocalStorage() {
    // store items with numeric qty/price explicitly
    const toStore = items.map(i => ({ id: i.id ?? null, name: i.name ?? "", price: Number(i.price) || 0, qty: Number(i.qty) || 0 }));
    localStorage.setItem("items", JSON.stringify(toStore));
    localStorage.setItem("customerName", customerName);
    localStorage.setItem("customerNumber", customerNumber);
    localStorage.setItem("prevDues", prevDues);
    localStorage.setItem("amountPaid", amountPaid);
  }

  // =================== Cart ===================
  function addItemToCart(e) {
    e.preventDefault();
    const itemName = $("#item-name").val().trim();
    const itemPrice = Number($("#item-price").val());
    const itemQty = Number($("#item-qty").val());
    const itemId = $("#inventory-select").val();

    // allow adding to cart even if customer isn't yet filled - user might add items first
    if (!itemName) { alert("Please enter item name."); $("#item-name").focus(); return; }
    if (!isFinite(itemPrice) || itemPrice <= 0) { alert("Please enter a valid price."); $("#item-price").focus(); return; }
    if (!isFinite(itemQty) || itemQty <= 0) { alert("Please enter a valid quantity."); $("#item-qty").focus(); return; }

    if (currentEditingInvoice) {
      if (itemId) {
        const tx = db.transaction("inventory", "readonly");
        tx.objectStore("inventory").get(itemId).onsuccess = e => {
          const inv = e.target.result;
          if (!inv) { alert("Inventory item not found."); return; }
          if (inv.stock < itemQty) { alert(`Not enough stock (available ${inv.stock})`); return; }
          reduceStock(itemId, itemQty);
          items.push({ id: itemId, name: itemName, price: Number(itemPrice), qty: Number(itemQty) });
          afterCartChange();
        };
      } else {
        items.push({ id: null, name: itemName, price: Number(itemPrice), qty: Number(itemQty) });
        afterCartChange();
      }
    } else {
      if (itemId) {
        const tx = db.transaction("inventory", "readonly");
        tx.objectStore("inventory").get(itemId).onsuccess = e => {
          const inv = e.target.result;
          if (!inv) { alert("Inventory item not found."); return; }
          if (inv.stock < itemQty) { alert(`Not enough stock (available ${inv.stock})`); return; }
          addToCart(itemId, itemName, Number(itemPrice), Number(itemQty));
        };
      } else {
        addToCart(null, itemName, Number(itemPrice), Number(itemQty));
      }
    }
  }

  function addToCart(id, name, price, qty) {
    const item = { id, name, price: Number(price) || 0, qty: Number(qty) || 0 };
    if (id) reduceStock(id, qty);
    items.push(item);
    afterCartChange();
  }

  function afterCartChange() {
    saveToLocalStorage();
    renderCart();
    updateTotalCost();
    updateTotalQty();
    updateTotalAmt();
    $("#item-name").val("");
    $("#item-price").val("");
    $("#item-qty").val("1");
    $("#inventory-select").val("");
    $("#inventory-select").focus();
  }

  function removeItemFromCart() {
    const idx = $(this).closest("tr").index();
    if (idx >= 0 && idx < items.length) {
      const it = items[idx];
      if (currentEditingInvoice) {
        const orig = currentEditingInvoice.items || [];
        const matched = orig.find(o => o.id && it.id && o.id === it.id && o.price === it.price && o.qty === it.qty);
        if (!matched && it.id) restoreStock(it.id, it.qty);
      } else {
        if (it.id) restoreStock(it.id, it.qty);
      }
      items.splice(idx, 1);
      afterCartChange();
    }
  }

  function renderCart() {
    const $tb = $("#cart-table tbody").empty();
    items.forEach(function (item) {
      const qty = Number(item.qty) || 0;
      const price = Number(item.price) || 0;
      $tb.append(`<tr>
        <td>${escapeHtml(item.name)}</td>
        <td>₹${price.toFixed(2)}</td>
        <td>${qty}</td>
        <td>₹${(price * qty).toFixed(2)}</td>
        <td><button class="btn btn-sm btn-danger"><i class="fa fa-trash"></i></button></td>
      </tr>`);
    });
  }

  // =================== Stock ===================
  function reduceStock(id, qty) {
    if (!id || !db) return;
    const tx = db.transaction("inventory", "readwrite");
    const store = tx.objectStore("inventory");
    store.get(id).onsuccess = e => {
      const item = e.target.result;
      if (!item) return;
      item.stock = Math.max(0, (item.stock || 0) - Number(qty));
      store.put(item);
      loadInventory();
      loadInventoryTable();
    };
  }

  function restoreStock(id, qty) {
    if (!id || !db) return;
    const tx = db.transaction("inventory", "readwrite");
    const store = tx.objectStore("inventory");
    store.get(id).onsuccess = e => {
      const item = e.target.result;
      if (!item) return;
      item.stock = (item.stock || 0) + Number(qty);
      store.put(item);
      loadInventory();
      loadInventoryTable();
    };
  }

  // =================== Calculations ===================
  function updateTotalCost() { $("#total-cost").text("₹" + getTotalCost().toFixed(2)); }
  function updateTotalAmt() { const totalAmt = getTotalCost() + (prevDues || 0); $("#total-amount").text("₹" + totalAmt.toFixed(2)); updateCurrentDue(); }
  function updateCurrentDue() { const totalAmt = getTotalCost() + (prevDues || 0); const curr = totalAmt - (amountPaid || 0); $("#current-due").text("₹" + curr.toFixed(2)); }
  function updateTotalQty() { $("#total-qty").text(getTotalQty()); }
  function getTotalQty() { return items.reduce((s, it) => s + (Number(it.qty) || 0), 0); }
  function getTotalCost() { return items.reduce((s, it) => s + ((Number(it.price) || 0) * (Number(it.qty) || 0)), 0); }

  // =================== Customers (add/edit/delete/search) ===================
  function addCustomerItem(e) {
    e.preventDefault();
    const name = $("#new-customer-name").val().trim();
    const phoneRaw = $("#new-customer-phone").val().trim();
    const phone = normalizePhone(phoneRaw);
    const due = parseFloat($("#new-customer-dues").val()) || 0;
    if (!name || !phone) { alert("Name and phone required"); return; }

    const tx = db.transaction("customers", "readwrite");
    const store = tx.objectStore("customers");
    const getReq = store.get(phone);
    getReq.onsuccess = () => {
      if (getReq.result) {
        alert("Customer with this phone already exists.");
        return;
      }
      const putReq = store.put({ name, phone, currentDue: due, lastPurchase: null, totalPurchases: 0 });
      putReq.onsuccess = () => {
        const modalEl = document.getElementById('addCustomerModal');
        const bsModal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);
        bsModal.hide();
        $("#add-customer-form")[0].reset();
        loadCustomersTable();
        alert("Customer added");
      };
      putReq.onerror = () => {
        console.error("Failed to add customer", putReq.error);
        alert("Failed to add customer. See console.");
      };
    };
    getReq.onerror = () => {
      console.error("Failed to check existing customer", getReq.error);
      alert("Failed to check customer. See console.");
    };
  }

  function loadCustomersTable() {
    if (!db) return;
    const tx = db.transaction("customers", "readonly");
    const store = tx.objectStore("customers");
    const req = store.getAll();
    req.onsuccess = () => {
      const arr = req.result || [];
      const $tb = $("#customers-table tbody").empty();
      arr.forEach(c => {
        const normPhone = normalizePhone(c.phone);
        $tb.append(`<tr>
          <td>${escapeHtml(c.name)}</td>
          <td>${escapeHtml(normPhone)}</td>
          <td>₹${(c.currentDue || 0).toFixed(2)}</td>
          <td>
            <button class="btn btn-sm btn-warning edit-customer" data-phone="${normPhone}"><i class="fa fa-edit"></i></button>
            <button class="btn btn-sm btn-danger delete-customer" data-phone="${normPhone}"><i class="fa fa-trash"></i></button>
          </td>
        </tr>`);
      });

      $(".edit-customer").off("click").on("click", function () {
        const phone = $(this).data("phone");
        editCustomer(phone);
      });
      $(".delete-customer").off("click").on("click", function () {
        const phone = $(this).data("phone");
        if (!confirm("Delete customer?")) return;
        deleteCustomer(phone, /*fromModal=*/false);
      });
    };
    req.onerror = () => console.error("Failed to load customers", req.error);
  }

  function editCustomer(phoneRaw) {
    const phone = normalizePhone(phoneRaw);
    const tx = db.transaction("customers", "readonly");
    const req = tx.objectStore("customers").get(phone);
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return alert("Customer not found");
      $("#edit-customer-name").val(c.name);
      $("#edit-customer-phone").val(c.phone);
      $("#edit-customer-dues").val(c.currentDue || 0);
      const modal = new bootstrap.Modal(document.getElementById("editCustomerModal"));
      modal.show();
    };
    req.onerror = () => console.error("Failed to fetch customer for edit", req.error);
  }

  function saveCustomerEdit(e) {
    e.preventDefault();
    const name = $("#edit-customer-name").val().trim();
    const phoneRaw = $("#edit-customer-phone").val().trim();
    const phone = normalizePhone(phoneRaw);
    const due = parseFloat($("#edit-customer-dues").val()) || 0;
    if (!name || !phone) { alert("Invalid"); return; }

    const tx = db.transaction("customers", "readwrite");
    const store = tx.objectStore("customers");
    const req = store.get(phone);
    req.onsuccess = () => {
      const c = req.result || { phone };
      c.name = name;
      c.currentDue = due;
      c.lastPurchase = c.lastPurchase || null;
      const putReq = store.put(c);
      putReq.onsuccess = () => {
        const modal = bootstrap.Modal.getInstance(document.getElementById("editCustomerModal")) || new bootstrap.Modal(document.getElementById("editCustomerModal"));
        modal.hide();
        loadCustomersTable();
        alert("Customer saved");
      };
      putReq.onerror = () => {
        console.error("Failed to save customer", putReq.error);
        alert("Failed to save customer. See console.");
      };
    };
    req.onerror = () => console.error("Failed to read customer for edit", req.error);
  }

  function deleteCustomer(phoneRaw, fromModal) {
    const phone = normalizePhone(phoneRaw);
    const tx = db.transaction("customers", "readwrite");
    const delReq = tx.objectStore("customers").delete(phone);
    delReq.onsuccess = () => {
      loadCustomersTable();
      if (fromModal) {
        const modal = bootstrap.Modal.getInstance(document.getElementById("editCustomerModal")) || new bootstrap.Modal(document.getElementById("editCustomerModal"));
        modal.hide();
      }
      alert("Customer deleted");
    };
    delReq.onerror = () => {
      console.error("Failed to delete customer", delReq.error);
      alert("Failed to delete customer. See console.");
    };
  }

  function searchCustomer() {
    const phoneRaw = $("#customer-search").val().trim();
    const phone = normalizePhone(phoneRaw);
    if (!phone) { alert("Enter phone"); return; }
    const tx = db.transaction("customers", "readonly");
    const req = tx.objectStore("customers").get(phone);
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        $("#customer-name").val(c.name);
        $("#customer-number").val(c.phone);
        $("#prev-dues").val(c.currentDue || 0);
        customerName = c.name; customerNumber = c.phone; prevDues = c.currentDue || 0;
        $("#prev-dues-display").text("₹" + prevDues.toFixed(2));
        saveToLocalStorage();
        updateTotalAmt();
        alert("Customer loaded");
      } else {
        alert("Customer not found");
      }
    };
    req.onerror = () => console.error("Failed to search customer", req.error);
  }

  // =================== Invoices (store/edit/reprint/delete) ===================
  function generateInvoiceNo() {
    const now = new Date();
    const Y = now.getFullYear();
    const M = String(now.getMonth() + 1).padStart(2, "0");
    const D = String(now.getDate()).padStart(2, "0");
    const h = String(now.getHours()).padStart(2, "0");
    const m = String(now.getMinutes()).padStart(2, "0");
    const s = String(now.getSeconds()).padStart(2, "0");
    const rnd = String(Math.floor(Math.random() * 9000) + 1000);
    return `INV-${Y}${M}${D}-${h}${m}${s}-${rnd}`;
  }

  async function saveInvoiceToDB() {
    if (!db) return Promise.resolve(null);

    return new Promise(async resolve => {
      if (currentEditingInvoice) {
        try {
          await applyStockDiffsForEdit(currentEditingInvoice, items);
        } catch (err) {
          alert(err.message || "Stock adjustment failed");
          return resolve(null);
        }

        const invoiceNo = currentEditingInvoice.invoiceNo;
        const totalCost = getTotalCost();
        const totalAmt = totalCost + (prevDues || 0);
        const currentDue = totalAmt - (amountPaid || 0);

        const tx = db.transaction("invoices", "readwrite");
        const store = tx.objectStore("invoices");
        const updated = Object.assign({}, currentEditingInvoice, {
          customerName,
          customerNumber: normalizePhone(customerNumber) || customerNumber,
          items: JSON.parse(JSON.stringify(items)),
          totalCost,
          prevDues,
          totalAmt,
          paid: amountPaid,
          currentDue,
          hasStamp: addStamp,
          lastModified: new Date()
        });
        store.put(updated);
        tx.oncomplete = () => {
          currentEditingInvoice = null;
          hideEditingBanner();
          loadInvoicesTable();
          resolve(invoiceNo);
        };
        tx.onerror = () => resolve(null);
      } else {
        const invoiceNo = generateInvoiceNo();
        const totalCost = getTotalCost();
        const totalAmt = totalCost + (prevDues || 0);
        const currentDue = totalAmt - (amountPaid || 0);

        const tx = db.transaction("invoices", "readwrite");
        tx.objectStore("invoices").put({
          invoiceNo,
          customerName,
          customerNumber: normalizePhone(customerNumber) || customerNumber,
          items: JSON.parse(JSON.stringify(items)),
          totalCost,
          prevDues,
          totalAmt,
          paid: amountPaid,
          currentDue,
          hasStamp: addStamp,
          createdAt: new Date(),
          lastModified: new Date()
        });
        tx.oncomplete = () => {
          loadInvoicesTable();
          resolve(invoiceNo);
        };
        tx.onerror = () => resolve(null);
      }
    });
  }

  function applyStockDiffsForEdit(originalInvoice, newItems) {
    return new Promise((resolve, reject) => {
      const orig = originalInvoice.items || [];
      const origMap = {};
      orig.forEach(it => { if (it.id) origMap[it.id] = (origMap[it.id] || 0) + Number(it.qty); });
      const newMap = {};
      newItems.forEach(it => { if (it.id) newMap[it.id] = (newMap[it.id] || 0) + Number(it.qty); });

      const ops = [];
      const allIds = new Set([...Object.keys(origMap), ...Object.keys(newMap)]);
      allIds.forEach(id => {
        const oQ = origMap[id] || 0;
        const nQ = newMap[id] || 0;
        const delta = nQ - oQ;
        if (delta > 0) ops.push({ type: 'reduce', id, qty: delta });
        else if (delta < 0) ops.push({ type: 'restore', id, qty: -delta });
      });

      const reduceOps = ops.filter(o => o.type === 'reduce');
      if (reduceOps.length === 0) {
        ops.forEach(o => { if (o.type === 'restore') restoreStock(o.id, o.qty); });
        return resolve();
      }

      const tx = db.transaction("inventory", "readonly");
      const store = tx.objectStore("inventory");
      let pendingChecks = reduceOps.length;
      let failed = null;

      reduceOps.forEach(op => {
        store.get(op.id).onsuccess = ev => {
          const it = ev.target.result;
          const avail = it ? (it.stock || 0) : 0;
          if (avail < op.qty) failed = `Not enough stock for item ${op.id}. Need ${op.qty}, available ${avail}.`;
          pendingChecks--;
          if (pendingChecks === 0) {
            if (failed) return reject(new Error(failed));
            ops.forEach(o => { if (o.type === 'restore') restoreStock(o.id, o.qty); });
            ops.forEach(o => { if (o.type === 'reduce') reduceStock(o.id, o.qty); });
            resolve();
          }
        };
        store.get(op.id).onerror = () => {
          pendingChecks--;
          if (pendingChecks === 0) {
            if (failed) return reject(new Error(failed));
            ops.forEach(o => { if (o.type === 'restore') restoreStock(o.id, o.qty); });
            ops.forEach(o => { if (o.type === 'reduce') reduceStock(o.id, o.qty); });
            resolve();
          }
        };
      });
    });
  }

  async function generateInvoice() {
    if (!customerName.trim()) { alert("Enter customer name"); $("#customer-name").focus(); return; }
    if (items.length === 0) { alert("Cart is empty"); return; }

    customerName = $("#customer-name").val().trim();
    customerNumber = $("#customer-number").val().trim();
    saveCustomerToDB();

    const invoiceNo = await saveInvoiceToDB();
    if (!invoiceNo) return;
    generateInvoicePrint(invoiceNo);

    setTimeout(() => {
      if (confirm("Invoice saved! Clear cart for next customer?")) clearAllInputs();
    }, 700);
  }

  function saveCustomerToDB() {
    if (!db || !customerNumber) return;
    const totalCost = getTotalCost();
    const totalAmt = totalCost + (prevDues || 0);
    const currentDue = totalAmt - (amountPaid || 0);
    const tx = db.transaction("customers", "readwrite");
    tx.objectStore("customers").put({
      name: customerName,
      phone: normalizePhone(customerNumber),
      currentDue,
      lastPurchase: new Date(),
      totalPurchases: (totalCost + (prevDues || 0))
    });
    tx.oncomplete = () => loadCustomersTable();
    tx.onerror = () => console.error("Failed to save customer on invoice", tx.error);
  }
function generateInvoicePrint(invoiceNo) {
  const totalCost = getTotalCost();
  const totalAmt = totalCost + (prevDues || 0);
  const currentDue = totalAmt - (amountPaid || 0);
  const totalQty = getTotalQty();
  const now = new Date();
  const dateStr = formatDate(now); // dd/mm/yyyy
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // Build items rows
  let itemsHtml = "";
  items.forEach((it, i) => {
    const qty = Number(it.qty) || 0;
    const price = Number(it.price) || 0;
    itemsHtml += `<tr>
      <td class="sn">${i+1}</td>
      <td class="desc">${escapeHtml(it.name)}</td>
      <td class="qty">${qty}</td>
      <td class="rate">₹${price.toFixed(2)}</td>
      <td class="amnt">₹${(price*qty).toFixed(2)}</td>
    </tr>`;
  });

  const invoiceData = {
    invoiceNo,
    date: new Date().toISOString(),
    time: timeStr,
    customerName,
    customerNumber,
    items: items.map(it => ({ id: it.id ?? null, name: it.name, price: Number(it.price)||0, qty: Number(it.qty)||0 })),
    totalQty,
    totalCost,
    prevDues,
    totalAmt,
    amountPaid,
    currentDue,
    hasStamp: addStamp
  };

  // Template: thermal-friendly compact styles to resemble your sample
  const invoiceHtml = `
<!doctype html>
<html>
<head><meta charset="utf-8"><title>Invoice ${invoiceNo}</title>
<link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
<style>
  /* General */
  body { font-family: Arial, Helvetica, sans-serif; margin:0; padding:8px 6px; color:#111; }
  .toolbar{position:fixed;top:8px;right:8px;z-index:9999;display:flex;gap:6px; font-size:12px;}
  @media print { .toolbar { display: none!important; } }
  .receipt { width:100%; max-width: 100%; box-sizing:border-box; }

  /* Header */
  .shop-name { font-weight:900; font-size:18px; text-align:center; letter-spacing:1px; text-transform:uppercase; }
  .shop-info { font-size:10px; text-align:center; margin-top:2px; margin-bottom:6px; }
  .divider { border-top:1px dotted #444; margin:6px 0; }

  /* Top info row */
  .info-row { display:flex; justify-content:space-between; font-size:11px; margin-bottom:6px; }
  .left-col, .right-col { width:48%; display:block; }
  .label { font-weight:700; font-size:11px; }

  /* Table */
  table.items { width:100%; border-collapse:collapse; font-size:11px; margin-bottom:6px; }
  table.items th, table.items td { padding:4px 2px; }
  table.items thead th { font-weight:700; border-bottom:1px solid #333; }
  table.items tbody td.desc { text-align:left; }
  table.items tbody td.sn, table.items tbody td.qty { text-align:center; width:8%; }
  table.items tbody td.rate, table.items tbody td.amnt { text-align:right; width:20%; }

  /* Totals area */
  .totals { display:block; margin-top:6px; font-size:12px; }
  .totals .row { display:flex; justify-content:space-between; padding:2px 0; border-bottom:1px dotted #ddd; }
  .totals .total-big { display:flex; justify-content:space-between; align-items:center; font-size:16px; margin:8px 0; }
  .right-strong { font-weight:800; }

  /* Footer */
  .thanks { text-align:center; margin-top:8px; font-size:12px; letter-spacing:0.5px; }

  /* Compact adjustments for thermal */
  .thermal-compact { font-size:11px; }
</style>
</head>
<body>
  <div class="toolbar">
    <button id="print-btn" class="btn btn-sm btn-primary">Print</button>
    <button id="download-html-btn" class="btn btn-sm btn-secondary">Download HTML</button>
    <button id="download-json-btn" class="btn btn-sm btn-info">Download JSON</button>
    <button id="download-pdf-thermal-btn" class="btn btn-sm btn-success">Download PDF (80mm)</button>
  </div>

  <div class="receipt thermal-compact" id="invoice-root">
    <div class="shop-name">JUNED READYMADE CENTRE</div>
    <div class="shop-info">TELHATTA BAZAR, SIWAN 8294257086</div>
    <div class="divider"></div>

    <div class="info-row">
      <div class="left-col">
        <div><span class="label">BILL TO:</span> ${escapeHtml(customerName || '')}</div>
        <div><span class="label">DATE:</span> ${dateStr}</div>
      </div>
      <div class="right-col" style="text-align:right">
        <div><span class="label">No.:</span> ${escapeHtml(customerNumber || '')}</div>
        <div><span class="label">TM:</span> ${timeStr}</div>
      </div>
    </div>

    <table class="items">
      <thead>
        <tr>
          <th style="width:6%;">SN</th>
          <th style="text-align:left;">DESCRIPTION</th>
          <th style="width:10%; text-align:center;">QTY</th>
          <th style="width:18%; text-align:right;">RATE</th>
          <th style="width:18%; text-align:right;">AMNT</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>

    <div class="divider"></div>

    <div class="totals">
      <div class="row"><div>TOT-QTY:</div><div class="right-strong"> ${totalQty}</div></div>

      <div class="total-big">
        <div style="font-weight:700;">TOTAL:</div>
        <div style="font-size:18px; font-weight:900;">₹ ${totalCost.toFixed(2)}</div>
      </div>

      <div class="row"><div>DUES:</div><div class="right-strong">₹ ${(prevDues||0).toFixed(2)}</div></div>
      <div class="row"><div>TOTAL AMT:</div><div class="right-strong">₹ ${totalAmt.toFixed(2)}</div></div>
      <div class="row"><div>CASH PAID:</div><div class="right-strong">₹ ${(amountPaid||0).toFixed(2)}</div></div>
      <div class="row"><div>CURR DUES:</div><div class="right-strong">₹ ${currentDue.toFixed(2)}</div></div>
    </div>

    <div class="divider"></div>
    <div class="thanks">THANKS FOR VISIT</div>
  </div>

  <script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.9.3/html2pdf.bundle.min.js"></script>
  <script>
    const INVOICE_DATA = ${JSON.stringify(invoiceData)};

    function initInvoiceWindow() {
      document.title = 'Invoice ${invoiceNo}';

      document.getElementById('print-btn').addEventListener('click', function () {
        window.print();
      });

      document.getElementById('download-html-btn').addEventListener('click', function () {
        const htmlContent = '<!doctype html>' + document.documentElement.outerHTML;
        const blob = new Blob([htmlContent], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'invoice-${invoiceNo}.html';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      });

      document.getElementById('download-json-btn').addEventListener('click', function () {
        const blob = new Blob([JSON.stringify(INVOICE_DATA, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'invoice-${invoiceNo}.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      });

      document.getElementById('download-pdf-thermal-btn').addEventListener('click', async function () {
        await generateThermalPdf('${invoiceNo}');
      });
    }

    async function generateThermalPdf(invNo) {
      const root = document.getElementById('invoice-root');
      // clone so we can measure and render without toolbar etc.
      const clone = root.cloneNode(true);

      // place off-screen to measure
      const off = document.createElement('div');
      off.style.position = 'absolute';
      off.style.left = '-9999px';
      off.style.top = '0';
      off.style.width = root.getBoundingClientRect().width + 'px';
      off.appendChild(clone);
      document.body.appendChild(off);

      // allow render of fonts/images
      await new Promise(r => setTimeout(r, 80));

      // measure px height and convert to mm
      const pxHeight = clone.getBoundingClientRect().height;
      const pxToMm = 0.264583; // approximate
      const mmHeight = Math.ceil(pxHeight * pxToMm);

      document.body.removeChild(off);

      const widthMm = 80;
      const heightMm = Math.max(120, mmHeight); // ensure a minimum height
      const opt = {
        margin: 2,
        filename: 'invoice-' + invNo + '.pdf',
        image: { type: 'jpeg', quality: 0.98 },
        html2canvas: { scale: 2, useCORS: true, logging: false },
        jsPDF: { unit: 'mm', format: [widthMm, heightMm], orientation: 'portrait' }
      };

      // Use a temporary container with the clone to ensure proper rendering
      const temp = document.createElement('div');
      temp.style.width = (widthMm / pxToMm) + 'px';
      temp.style.position = 'absolute';
      temp.style.left = '-9999px';
      temp.appendChild(clone);
      document.body.appendChild(temp);

      try {
        await html2pdf().set(opt).from(clone).save();
      } catch (err) {
        console.error('PDF generation failed', err);
        alert('PDF generation failed: ' + (err && err.message || err));
      } finally {
        document.body.removeChild(temp);
      }
    }

    window.addEventListener('load', initInvoiceWindow);
  </script>
</body>
</html>
`;

  // open popup and write
  const w = window.open("", "_blank");
  w.document.open();
  w.document.write(invoiceHtml);
  w.document.close();
  try { w.focus(); } catch (err) { /* ignore */ }
}

  function loadInvoicesTable() {
    if (!db) return;
    const tx = db.transaction("invoices", "readonly");
    const store = tx.objectStore("invoices");
    const req = store.getAll();
    req.onsuccess = () => {
      const arr = req.result || [];
      arr.sort((a,b) => new Date(b.createdAt || b.lastModified) - new Date(a.createdAt || a.lastModified));
      const $tb = $("#invoices-table tbody").empty();
      arr.forEach(inv => {
        $tb.append(`<tr>
          <td>${escapeHtml(inv.invoiceNo)}</td>
          <td>${formatDate(inv.createdAt || inv.lastModified)}</td>
          <td>${escapeHtml(inv.customerName || '')}</td>
          <td>₹${(inv.totalCost||0).toFixed(2)}</td>
          <td>₹${(inv.currentDue||0).toFixed(2)}</td>
          <td>
            <button class="btn btn-sm btn-primary edit-invoice" data-invoice="${inv.invoiceNo}"><i class="fa fa-edit"></i></button>
            <button class="btn btn-sm btn-info reprint-invoice" data-invoice="${inv.invoiceNo}"><i class="fa fa-print"></i></button>
            <button class="btn btn-sm btn-danger delete-invoice" data-invoice="${inv.invoiceNo}"><i class="fa fa-trash"></i></button>
          </td>
        </tr>`);
      });

      $(".edit-invoice").off("click").on("click", function () {
        editInvoice($(this).data("invoice"));
      });
      $(".reprint-invoice").off("click").on("click", function () {
        reprintInvoice($(this).data("invoice"));
      });
      $(".delete-invoice").off("click").on("click", function () {
        const invoiceNo = $(this).data("invoice");
        if (!confirm("Delete invoice and restore stock?")) return;
        deleteInvoice(invoiceNo);
      });
    };
    req.onerror = () => console.error("Failed to load invoices", req.error);
  }

  function editInvoice(invoiceNo) {
    const tx = db.transaction("invoices", "readonly");
    const req = tx.objectStore("invoices").get(invoiceNo);
    req.onsuccess = () => {
      const inv = req.result;
      if (!inv) return alert("Invoice not found");
      currentEditingInvoice = inv;
      items = JSON.parse(JSON.stringify(inv.items || [])).map(it => ({ ...it, qty: Number(it.qty) || 0, price: Number(it.price) || 0 }));
      customerName = inv.customerName || '';
      customerNumber = inv.customerNumber || '';
      prevDues = inv.prevDues || 0;
      amountPaid = inv.paid || 0;
      $("#customer-name").val(customerName);
      $("#customer-number").val(customerNumber);
      $("#prev-dues").val(prevDues);
      $("#amount-paid").val(amountPaid);
      $("#prev-dues-display").text("₹" + prevDues.toFixed(2));
      renderCart();
      updateTotalCost();
      updateTotalQty();
      updateTotalAmt();
      showEditingBanner(inv.invoiceNo);
      alert("Invoice loaded for editing. Make changes and click Generate Invoice to save.");
    };
    req.onerror = () => console.error("Failed to load invoice for edit", req.error);
  }

  function reprintInvoice(invoiceNo) {
    const tx = db.transaction("invoices", "readonly");
    const req = tx.objectStore("invoices").get(invoiceNo);
    req.onsuccess = () => {
      const inv = req.result;
      if (!inv) return alert("Invoice not found");
      const prevCart = items;
      const prevCustomerName = customerName;
      const prevCustomerNumber = customerNumber;
      const prevPrevDues = prevDues;
      const prevAmountPaid = amountPaid;
      items = inv.items || [];
      customerName = inv.customerName || '';
      customerNumber = inv.customerNumber || '';
      prevDues = inv.prevDues || 0;
      amountPaid = inv.paid || 0;
      generateInvoicePrint(inv.invoiceNo);
      items = prevCart;
      customerName = prevCustomerName;
      customerNumber = prevCustomerNumber;
      prevDues = prevPrevDues;
      amountPaid = prevAmountPaid;
      renderCart();
      updateTotalCost();
      updateTotalQty();
      updateTotalAmt();
    };
    req.onerror = () => console.error("Failed to reprint invoice", req.error);
  }

  function deleteInvoice(invoiceNo) {
    const tx = db.transaction(["invoices","inventory"], "readwrite");
    const invStore = tx.objectStore("invoices");
    const invReq = invStore.get(invoiceNo);
    invReq.onsuccess = () => {
      const inv = invReq.result;
      if (!inv) { alert("Invoice not found"); return; }
      (inv.items || []).forEach(it => {
        if (it.id) {
          const store = tx.objectStore("inventory");
          store.get(it.id).onsuccess = ev => {
            const item = ev.target.result;
            if (!item) return;
            item.stock = (item.stock || 0) + it.qty;
            tx.objectStore("inventory").put(item);
          };
        }
      });
      invStore.delete(invoiceNo);
    };
    invReq.onerror = () => console.error("Failed to load invoice for delete", invReq.error);

    tx.oncomplete = () => {
      loadInventory();
      loadInventoryTable();
      loadInvoicesTable();
      alert("Invoice deleted and stock restored.");
    };
    tx.onerror = () => {
      console.error("Failed to delete invoice", tx.error);
      alert("Failed to delete invoice.");
    };
  }

  function cancelEdit() {
    if (!currentEditingInvoice) return;
    if (!confirm("Cancel editing this invoice? Unsaved changes will be lost.")) return;
    currentEditingInvoice = null;
    hideEditingBanner();
    items = [];
    customerName = "";
    customerNumber = "";
    prevDues = 0;
    amountPaid = 0;
    $("#customer-name,#customer-number,#prev-dues,#amount-paid,#customer-search,#item-name,#item-price,#item-qty").val("");
    $("#prev-dues-display").text("₹0.00");
    saveToLocalStorage();
    renderCart();
    updateTotalCost();
    updateTotalQty();
    updateTotalAmt();
    loadInventory();
    loadInventoryTable();
  }

  function showEditingBanner(invoiceNo) { $("#editing-invoice-no").text(invoiceNo); $("#editing-banner").show(); }
  function hideEditingBanner() { $("#editing-invoice-no").text(''); $("#editing-banner").hide(); }

  // =================== Inventory functions ===================
  function loadInventory() {
    if (!db) return;
    const tx = db.transaction("inventory", "readonly");
    const store = tx.objectStore("inventory");
    const req = store.getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      const $sel = $("#inventory-select").empty().append(`<option value="">-- Select Item --</option>`);
      list.forEach(item => {
        const cls = (item.stock < 10) ? 'low-stock' : '';
        $sel.append(`<option value="${item.id}" class="${cls}">${item.name} - ₹${item.price} (Stock: ${item.stock})</option>`);
      });
    };
    req.onerror = () => console.error("Failed to load inventory", req.error);
  }

  function loadInventoryTable() {
    if (!db) return;
    const tx = db.transaction("inventory", "readonly");
    const store = tx.objectStore("inventory");
    const req = store.getAll();
    req.onsuccess = () => {
      const arr = req.result || [];
      const $tb = $("#inventory-table tbody").empty();
      arr.forEach(item => {
        const cls = (item.stock < 10) ? 'low-stock' : '';
        $tb.append(`<tr>
          <td>${item.id}</td>
          <td>${escapeHtml(item.name)}</td>
          <td>₹${item.price.toFixed(2)}</td>
          <td class="${cls}">${item.stock}</td>
          <td>₹${(item.price * item.stock).toFixed(2)}</td>
          <td>
            <button class="btn btn-sm btn-warning edit-item" data-id="${item.id}"><i class="fa fa-edit"></i></button>
            <button class="btn btn-sm btn-danger delete-item" data-id="${item.id}"><i class="fa fa-trash"></i></button>
          </td>
        </tr>`);
      });

      $(".edit-item").off("click").on("click", function () { editInventoryItem($(this).data("id")); });
      $(".delete-item").off("click").on("click", function () { const id = $(this).data("id"); if (!confirm("Delete item?")) return; deleteInventoryItem(id); });
    };
    req.onerror = () => console.error("Failed to load inventory table", req.error);
  }

  function addInventoryItem(e) {
    e.preventDefault();
    const id = $("#new-item-id").val().trim();
    const name = $("#new-item-name").val().trim();
    const price = parseFloat($("#new-item-price").val());
    const stock = parseInt($("#new-item-stock").val(), 10);
    if (!id || !name || isNaN(price) || isNaN(stock)) { alert("Fill all fields correctly"); return; }

    const tx = db.transaction("inventory", "readwrite");
    const store = tx.objectStore("inventory");
    const getReq = store.get(id);
    getReq.onsuccess = () => {
      if (getReq.result) { alert("ID already exists"); return; }
      const addReq = store.add({ id, name, price, stock });
      addReq.onsuccess = () => {
        const modalEl = document.getElementById('addInventoryModal');
        const bsModal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);
        bsModal.hide();
        $("#add-inventory-form")[0].reset();
        loadInventory();
        loadInventoryTable();
        alert("Item added");
      };
      addReq.onerror = () => console.error("Failed to add inventory", addReq.error);
    };
    getReq.onerror = () => console.error("Inventory get error", getReq.error);
  }

  function editInventoryItem(id) {
    const tx = db.transaction("inventory", "readonly");
    const req = tx.objectStore("inventory").get(id);
    req.onsuccess = () => {
      const it = req.result;
      if (!it) return alert("Not found");
      $("#edit-item-id").val(it.id);
      $("#edit-item-name").val(it.name);
      $("#edit-item-price").val(it.price);
      $("#edit-item-stock").val(it.stock);
      const modal = new bootstrap.Modal(document.getElementById("editInventoryModal"));
      modal.show();
    };
    req.onerror = () => console.error("Failed to fetch inventory for edit", req.error);
  }

  function saveInventoryEdit(e) {
    e.preventDefault();
    const id = $("#edit-item-id").val();
    const name = $("#edit-item-name").val().trim();
    const price = parseFloat($("#edit-item-price").val());
    const stock = parseInt($("#edit-item-stock").val(), 10);
    if (!id || !name || isNaN(price) || isNaN(stock)) { alert("Fill fields correctly"); return; }

    const tx = db.transaction("inventory", "readwrite");
    const store = tx.objectStore("inventory");
    const req = store.get(id);
    req.onsuccess = () => {
      const it = req.result;
      if (!it) return alert("Item not found");
      it.name = name;
      it.price = price;
      it.stock = stock;
      const putReq = store.put(it);
      putReq.onsuccess = () => {
        loadInventory();
        loadInventoryTable();
        const modal = bootstrap.Modal.getInstance(document.getElementById("editInventoryModal")) || new bootstrap.Modal(document.getElementById("editInventoryModal"));
        modal.hide();
        alert("Inventory updated");
      };
      putReq.onerror = () => console.error("Failed to update inventory", putReq.error);
    };
    req.onerror = () => console.error("Failed to read inventory for edit", req.error);
  }

  function deleteInventoryItem(id) {
    const tx = db.transaction("inventory", "readwrite");
    const delReq = tx.objectStore("inventory").delete(id);
    delReq.onsuccess = () => {
      loadInventory();
      loadInventoryTable();
      alert("Deleted");
    };
    delReq.onerror = () => console.error("Failed to delete inventory", delReq.error);
  }

  // =================== UI Helpers ===================
  function clearAllInputs() {
    if (!confirm("Are you sure you want to clear all data?")) return;
    currentEditingInvoice = null;
    hideEditingBanner();
    items.forEach(it => { if (it.id) restoreStock(it.id, it.qty); });
    localStorage.clear();
    items = []; customerName = ""; customerNumber = ""; prevDues = 0; amountPaid = 0; addStamp = false;
    $("#customer-name,#customer-number,#customer-search,#prev-dues,#amount-paid,#item-name,#item-price,#item-qty").val("");
    $("#inventory-select").val("");
    $("#cart-table tbody").empty();
    $("#total-cost").text("₹0.00");
    $("#total-amount").text("₹0.00");
    $("#current-due").text("₹0.00");
    $("#total-qty").text("0");
    $("#prev-dues-display").text("₹0.00");
    $("#stamp-button").removeClass("btn-success").addClass("btn-info").html('<i class="fa fa-stamp"></i> Mark as Paid');
    saveToLocalStorage();
    loadInventory();
    loadInventoryTable();
    loadCustomersTable();
    loadInvoicesTable();
  }

  function toggleStamp() {
    addStamp = !addStamp;
    const $b = $("#stamp-button");
    $b.toggleClass("btn-info btn-success");
    $b.html(addStamp ? '<i class="fa fa-check"></i> Paid ✓' : '<i class="fa fa-stamp"></i> Mark as Paid');
  }

  // =================== Misc Utils ===================
  function formatDate(d) { if (!(d instanceof Date)) d = new Date(d); const dd = String(d.getDate()).padStart(2,"0"); const mm = String(d.getMonth()+1).padStart(2,"0"); const yyyy = d.getFullYear(); return dd + "/" + mm + "/" + yyyy; }
  function escapeHtml(str) { if (!str) return ''; return String(str).replace(/[&<>"']/g, function (m) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]; }); }

  // placeholder - existing function used in listeners (no-op if not implemented)
  function generateWhatsAppBill(){ alert('WhatsApp bill feature not implemented in snippet'); }
});