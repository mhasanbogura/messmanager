const App = {
    currentUser: null, messId: null, messCode: null, messName: null,
    currentPage: 'dashboard', userRole: 'member', _keyMode: 'email',
    _skipCache: new Set(),
    _cacheVersion: 0,

    // ── offline cache helpers ──────────────────────────────────
    _cacheSet(key, data) {
        try { localStorage.setItem('mc_' + this.messId + '_' + key, JSON.stringify(data)); } catch (e) {}
    },
    _cacheGet(key) {
        try { const v = localStorage.getItem('mc_' + this.messId + '_' + key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
    },
    _cacheSetGlobal(key, data) {
        try { localStorage.setItem('mcg_' + key, JSON.stringify(data)); } catch (e) {}
    },
    _cacheGetGlobal(key) {
        try { const v = localStorage.getItem('mcg_' + key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
    },
    // Offline a cached page is the only data there is, so a save must keep it:
    // the queued change is overlaid on top instead (see _applyPending).
    _cacheClear(...keys) {
        if (this._offline()) return;
        this._cacheVersion++;
        keys.forEach(k => { try { localStorage.removeItem('mc_' + this.messId + '_' + k); } catch (e) {} });
    },
    _cacheClearAll() {
        if (this._offline()) return;
        this._cacheVersion++;
        const prefix = 'mc_' + this.messId + '_';
        try { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k && k.startsWith(prefix)) localStorage.removeItem(k); } } catch (e) {}
    },
    // ── connectivity ──────────────────────────────────────────────
    // The Android WebView builds navigator.onLine from ConnectivityManager and
    // reports "off" when the app may not read network state (no
    // ACCESS_NETWORK_STATE) or right after a cold start. Every online check in
    // the app goes through _offline() so a wrong WebView flag can no longer make
    // the UI claim to be offline and turn real writes into "queued" ones.
    _nativeOnline() {
        try {
            const bridge = window.AndroidBridge;
            if (bridge && typeof bridge.isNetworkAvailable === 'function') {
                const v = bridge.isNetworkAvailable();
                if (typeof v === 'boolean') return v;
            }
        } catch (e) {}
        return null;
    },
    _online() {
        // On Android the app's own check is the authority: it knows when the
        // WiFi/mobile link really went away, so a real outage is reported even
        // after the app has been online for a while.
        const native = this._nativeOnline();
        if (native === true) return true;
        if (native === false) return false;
        // No bridge (browser build): trust the WebView flag, but let a fetch or
        // the Firebase socket that succeeded a few seconds ago cover the case
        // where the WebView flag is stuck on false.
        if (navigator.onLine) return true;
        const provenAt = this._netProvenAt || 0;
        return (Date.now() - provenAt) < 12000;
    },
    _offline() {
        return !this._online();
    },
    _fixWebViewOnlineFlag() {
        try {
            if (this._onLinePatched) return;
            const bridge = window.AndroidBridge;
            if (!bridge || typeof bridge.isNetworkAvailable !== 'function') return;
            const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
            if (!desc || typeof desc.get !== 'function') return;
            const webviewFlag = () => desc.get.call(navigator);
            const nativeOnline = () => {
                try { return bridge.isNetworkAvailable() === true; } catch (e) { return false; }
            };
            Object.defineProperty(navigator, 'onLine', {
                configurable: true,
                enumerable: true,
                get: () => nativeOnline() || webviewFlag(),
            });
            this._onLinePatched = true;
            if (nativeOnline() && !webviewFlag()) this._netProvenAt = Date.now();
        } catch (e) {}
    },
    async _dbGet(path, cacheKey) {
        const offline = this._offline();
        let forceFresh = cacheKey && this._skipCache.has(cacheKey);
        if (forceFresh && cacheKey) this._skipCache.delete(cacheKey);
        // Offline the cached page is the only data there is, so show it even
        // when the caller asked for a fresh read.
        if (offline) forceFresh = false;
        if (cacheKey && !forceFresh) {
            const cached = this._cacheGet(cacheKey);
            // A cached empty object is a real answer ("no notices yet", "no
            // meals today"), not a miss. Treating it as a miss made the
            // dashboard wait for a network round trip on every cold start, and
            // up to the 5s timeout when the socket was still connecting.
            if (cached !== null && typeof cached === 'object') {
                if (!offline) this._dbBgRefresh(path, cacheKey);
                return cached;
            }
        }
        if (offline) return {};
        try {
            const snap = await Promise.race([
                db.ref(path).once('value'),
                new Promise((_, rej) => setTimeout(() => rej(new Error('fb-timeout')), 5000))
            ]);
            const data = snap.val() || {};
            if (cacheKey) this._cacheSet(cacheKey, data);
            return data;
        } catch (e) {
            return {};
        }
    },
    // Member names for the add forms and the members lists: the cached copy
    // plus anything still waiting in the offline queue. A cold start that began
    // offline must still be able to add a meal, an expense or money — the raw
    // read timed out offline and left those forms empty, which made the pages
    // look like they needed an online login first.
    async _cachedMembers() {
        if (!this.messId) return {};
        const path = `messes/${this.messId}/members`;
        return this._applyPending(path, (await this._dbGet(path, 'members')) || {});
    },
    // Meals for one day, readable offline: the day's own cached copy, then
    // the whole cached month, with the queued meals overlaid on top.
    async _mealsForDay(dateKey) {
        if (!this.messId) return {};
        const path = `messes/${this.messId}/meals/${dateKey}`;
        let day = await this._dbGet(path, 'meals_today_' + dateKey);
        if ((!day || !Object.keys(day).length) && this._offline()) {
            const month = this._cacheGet('meals_month') || {};
            day = month[dateKey] || {};
        }
        return this._applyPending(path, day || {});
    },
    // Expense items for the Special Meal panel, readable offline.
    async _cachedBazarItems() {
        if (!this.messId) return {};
        const path = `messes/${this.messId}/bazarItems`;
        return this._applyPending(path, (await this._dbGet(path, 'bazarItems')) || {});
    },
    _toEnDigits(s) {
        return s.replace(/[\u09E6-\u09EF]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d));
    },
    async _dbBgRefresh(path, cacheKey) {
        const ver = this._cacheVersion;
        try {
            const snap = await db.ref(path).once('value');
            if (this._cacheVersion !== ver) return;
            const fresh = snap.val() || {};
            const cached = this._cacheGet(cacheKey);
            this._cacheSet(cacheKey, fresh);
            // The page was drawn from the cached copy, so a change made elsewhere
            // (join, approval, merged duplicate) would never show up. Redraw once
            // the fresh copy differs; throttled so it cannot loop.
            const sig = o => Object.keys(o || {}).sort().map(k => k + '=' + JSON.stringify(o[k])).join('&');
            if (this.messId && sig(fresh) !== sig(cached)) {
                this._bgRefreshQueued = this._bgRefreshQueued || {};
                if (!this._bgRefreshQueued[cacheKey]) {
                    this._bgRefreshQueued[cacheKey] = true;
                    setTimeout(() => {
                        this._bgRefreshQueued[cacheKey] = false;
                        try { this._refreshCurrentPage(); } catch (e) {}
                    }, 400);
                }
            }
        } catch (e) {}
    },
    async _dbRef(query) {
        try {
            const snap = await Promise.race([
                query.once('value'),
                new Promise((_, rej) => setTimeout(() => rej(new Error('fb-timeout')), 5000))
            ]);
            return snap;
        } catch (e) { return { val: () => null, exists: () => false }; }
    },

    // ── i18n ───────────────────────────────────────────────────
    _translations: {
        // Nav
        nav_dashboard:'Dashboard',nav_mess:'Mess',nav_expense:'Expense',nav_meal:'Meal',nav_money:'Deposit',nav_settings:'Settings',
        // Dashboard
        dash_greet_morning:'Good morning',dash_greet_afternoon:'Good afternoon',dash_greet_evening:'Good evening',
        dash_share:'Share',dash_manager:'Manager',dash_current_month:'Month',dash_notice:'Notice',
        dash_notice_preview:'Pin a notice for the whole house',dash_today:'Today is',dash_breakfast:'Breakfast',dash_lunch:'Lunch',dash_dinner:'Dinner',
        dash_meal:'Meal',dash_deposit:'Deposit',dash_meal_deposit:'Meal Deposit',dash_util_deposit:'Utility Deposit',dash_balance:'Balance',dash_expense_per_meal:'Meal Rate',
        dash_utility:'Utility',dash_expense_per_utility:'Expense per utility',dash_analyse:'Analyze',
        dash_electricity:'Electricity',dash_view_details:'View Details',
        dash_meal_summary:'Meal Summary',dash_util_others:'Rent, Utilities & Others',
        dash_table_name:'Name',dash_table_total:'Total',dash_table_expense:'Cost (৳)',dash_table_deposit:'Deposit (৳)',dash_table_balance:'Balance (৳)',dash_ms_deposit:'Deposit (৳)',dash_ms_balance:'Balance (৳)',
        dash_table_rent:'Rent (৳)',dash_table_cook:'Khala (৳)',dash_table_util_others:'Utilities (৳)',
        dash_no_data:'No data',
        // Expense Today
        dt_title:'Expense Today',dt_banner:'Expense today',dt_nobody:'Nobody assigned',
        dt_unassigned:'Unassigned dates',dt_all_assigned:'All dates assigned',dt_day:'day(s)',
        dt_no_dates:'No dates yet — tap edit to assign',dt_no_members:'No members',
        // Mess Management
        mm_title:'Mess Management',mm_leave:'Leave',mm_my_mess:'My Mess',mm_mess_id:'Mess ID',mm_edit:'Edit',
        mm_tab_members:'Members',mm_tab_peoples:'People',mm_tab_perms:'Permissions',
        mm_members_info:"Meals, costs, and balances are tracked for each member. Add everyone who eats here — they don't need the app.",
        mm_add_member:'Enter member name',mm_add:'Add',mm_add_hint:'Unique name; letters, numbers & spaces only (e.g. Ziad1, Ziad2)',
        mm_total:'Total Members',mm_no_members:'No members yet',
        mm_peoples_info:"People who have the app and joined this mess. Joining doesn't add someone to the meal list — add them under Members.",
        mm_no_peoples:'No people have joined yet',mm_role_manager:'Manager',mm_role_you:'You',
        mm_perms_info:"What each person can do — manage expenses, deposits, meals, and lists. Only people who joined appear here; members who haven't opened the app have no permissions to grant.",
        mm_perms_manager_note:'The manager always has every permission, whether these are checked or not.',
        mm_perm_add_expense:'Manage Expenses',mm_perm_manage_money:'Manage Deposits',mm_perm_manage_meals:'Manage Meals',
        mm_perm_manage_perms:'Manage Permissions',mm_perm_manage_people:'Manage People & Members',
        mm_no_perms:'No people to set permissions for',
        // Page subtitles under each page title
        mm_sub:'Members, permissions, and your mess code.',me_sub:'Meal counts for every member, day by day.',
        el_sub:'All meal, utility, and shared costs this month.',mm2_sub:'Deposits and balances for every member.',
        // Meal Entry
        me_title:'Meal Records',me_current_month:'Month:',me_view:'View',
        me_breakfast:'Breakfast',me_lunch:'Lunch',me_dinner:'Dinner',me_add:'Add',
        me_no_members:'No members',me_error:'Error loading',
        // Add Meal
        am_title:'Add Meal',am_select_date:'Select meal date',am_set_counts:'Set member meal counts',
        am_add_meal:'Add',am_total:'Total:',am_breakfast:'Breakfast',am_lunch:'Lunch',am_dinner:'Dinner',
        am_no_members:'No members',
        // Meal Records
        mr_title:'Meal History',mr_current_month:'Month:',mr_loading:'Loading...',
        mr_no_edits:'No meal edits this month',mr_removed_by:'Removed by:',mr_added_by:'Added by:',
        mr_meals:'meal(s)',mr_removed:'Removed',mr_added:'Added',mr_error:'Error loading',
        // Expense List
        el_title:'Expense List',el_current_month:'Month:',
        el_tab_meal:'Meal',el_tab_utility:'Rent, Utilities & Others',el_add:'Add',
        el_no_items:'No cost items this month',el_item:'ITEM',el_money_from:'PAID BY',el_total:'TOTAL',
        el_divided_to:'MEMBER',el_each:'EACH',el_delete:'Delete',el_edit:'Edit',
        el_each_label:'each',el_members:'member(s)',
        // Money Management
        mm2_title:'Member Deposits',mm2_current_month:'Month:',
        mm2_tab_meal:'Meal',mm2_tab_utility:'Rent, Utilities & Others',mm2_add:'Add',
        mm2_no_deposits:'No deposits this month',mm2_money_from:'DEPOSITED BY',mm2_amount:'AMOUNT',
        mm2_delete:'Delete',mm2_edit:'Edit',
        // Add Expense
        ae_title:'Add Expense',ae_tab_meal:'Meal',ae_tab_utility:'Rent, Utilities & Others',
        ae_money_from:'Paid by:',ae_manager:'Manager',ae_done_by:'Done by:',
        ae_item_name:'Item name',ae_expense:'Expense',ae_add_another:'Add another item',
        ae_add_from_text:'Add from Text',
        ae_ft_hint:'Enter items one per line or separate them with commas: Name · Qty+Unit · Expense. Qty and unit are optional. Example: চাল 5kg 300, ডাল 100',
        ae_hint:'Add each item on its own line. The Analysis page can then show which items cost you the most.',
        ae_type:'Type:',ae_rent:'Rent',ae_electricity:'Electricity',ae_wifi:'Wi-Fi',ae_others:'Others',
        ae_total_bill:'Total bill amount',ae_expense_from:'Expense from:',ae_divided_to:'Divided to:',
        ae_select_all:'Select all',ae_selected:'selected',ae_footer_hint:'total',ae_select_date:'Select expense date',
        // Add Deposit
        ad_title:'Add Deposit',ad_tab_meal:'Meal',ad_tab_utility:'Rent, Utilities & Others',
        ad_money_from:'Deposited by:',ad_amount:'Enter Amount',ad_select_date:'Select deposit date',
        // Deleted Expenses
        de_title:'Deleted Expenses',de_current_month:'Month:',de_loading:'Loading...',
        de_no_items:'No deleted costs this month',de_deleted_by:'Deleted by:',
        de_utility:'Rent, Utilities & Others',de_meal:'Meal',
        de_expense:'Expense:',de_orig_added_by:'Originally added by:',de_error:'Error loading',
        // Deleted Transactions
        dt2_title:'Deleted Transactions',dt2_loading:'Loading...',
        dt2_no_items:'No deleted deposits this month',dt2_deleted_by:'Deleted by:',
        // Notice Board
        nb_title:'Notice Board',nb_empty:'The board is empty',nb_empty_desc:'Pin a notice and everyone in the house gets a notification.',
        nb_pin:'Pin a notice',nb_modal_title:'Pin a notice',nb_notice_label:'Notice for the whole house',
        nb_placeholder:'Write the notice here...',nb_pin_btn:'Pin',
        // Bazar Note
        bn_title:'Bazar Note',bn_anyone_can:'Anyone can add to the Bazar note',
        bn_anyone_go:'Anyone can go to the bazar with Bazar Mode — even without Bazar Entry permission',
        bn_draft:'Note down whatever the house needs, ready for the next time somebody goes shopping. It is a DRAFT — add and remove freely, because nothing here is counted or charged to anybody yet.',
        bn_bazar_mode:'When somebody starts Bazar Mode, this list goes with them. They fill in the prices as they buy — that works with no internet — and only at the end does any of it become real, on the Bazar list.',
        bn_placeholder:'What do we need?',bn_go_bazar:'Go to bazar',bn_empty_list:'Nothing on the list. Add whatever the house has run out of — anyone can.',
        // Menu Today
        mt_title:'Menu Today',mt_dinner_now:'Dinner now',mt_after_8pm:'after 8:00pm',mt_nothing_set:'Nothing set for now',
        mt_tab_upcoming:'Upcoming menus',mt_tab_items:'Items',mt_tab_special:'Special days',
        mt_add:'Add',mt_nothing_set_day:'Nothing set',mt_today:'Today',mt_items_shared:'Items shared across all menus',
        mt_no_items:'No items yet',mt_special_days:'Special menus for specific dates',mt_add_special:'Add special day',
        mt_coming_soon:'Menu history coming soon',
        // Analysis
        an_title:'Analysis',an_month:'Month',an_current_month:'Month:',an_tab_meal:'Meal',an_tab_utility:'Utility',
        an_total_meals:'Total meals',an_meal_bazar:'Meal bazar',an_members:'Members',
        an_expense_per_meal:'Meal Rate',an_bazar:'Bazar',an_meals_label:'Meals',
        an_member_balances:'Member balances',an_credit_hint:'Green = in credit · Red = owes (deposit − meal cost)',
        an_expense_trend:'Expense per Meal trend',an_vs_last_month:'vs last month',
        an_costlier:'costlier',an_cheaper:'cheaper',
        an_meal_share:'Meal share by member',an_who_ate:'Who ate how much of the',an_meals_count:'meals',
        an_bazar_by_day:'Bazar by day',an_spent_across:'spent across the month',
        an_meals_by_day:'Meals by day',an_meals_across:'meals across the month',
        an_top10_bazar:'Bazar Cost Breakdown',an_items:'items',
        an_total_utility:'Total utility',an_rent:'Rent',an_other_utility:'Other utility',
        an_util_balance:'Balance',an_collection:'Collection',an_spending:'Spending',
        an_util_credit_hint:'Green = in credit · Red = owes (utility deposit − cost share)',
        an_util_expense_trend:'Expense per utility trend',
        an_util_by_day:'Utility cost by day',an_util_across:'utility cost across the month',
        an_top10_util:'Utility Cost Breakdown',
        // Profile
        prof_title:'Settings',
        prof_general:'GENERAL',
        prof_device_theme:'Device Theme',prof_device_theme_hint:'Automatically switch theme based on system',
        prof_oled_theme:'OLED Theme',prof_oled_theme_hint:'Use OLED black backdrop for eye comfort',
        prof_language:'Language',prof_lang_desc:'Choose your preferred language',
        prof_auto_update:'Auto Update',
        prof_account:'ACCOUNT',prof_leave_mess:'Leave Mess',prof_logout:'Sign out',prof_reset_pwd:'Reset password',prof_delete:'Delete account',
        prof_more:'MORE',prof_share_app:'Share App',prof_get_app:'Get Android App',prof_about:'About App',prof_contact:'Contact Developer',
        prof_elec_card:'Electricity Card',prof_manage_elec:'Add DESCO/NESCO Account',
        prof_version:'Version 1.7.26 (build 1111)',
        prof_update:'Update App',prof_update_available:'Update available',prof_download:'Download App',
        // Duty editor
        de_assign_dates:'Assign dates',de_yours:'yours',de_taken:'taken (tap to take over)',de_done:'Done',
        // Select Month
        sm_title:'Select Month',sm_ok:'OK',
        // View Settings
        vs_title:'View Settings',vs_select_rows:'Select which meal rows to show in the table:',
        // Edit Expense Modal
        eem_title:'Edit Expense',eem_item_name:'Item name',eem_money_from:'Paid by',
        eem_date:'Date',eem_expense:'Expense (৳)',eem_cancel:'Cancel',eem_save:'Save',
        // Edit Deposit Modal
        edm_title:'Edit Deposit',edm_money_from:'Deposited by',edm_date:'Date',
        edm_amount:'Amount (৳)',edm_category:'Category',edm_meal:'Meal',edm_utility:'Utility',
        edm_cancel:'Cancel',edm_save:'Save',
        // Auth
        auth_title:'Mess Manager',auth_subtitle:'Manage your mess easily',
        auth_email_ph:'Email address',auth_pass_ph:'Password',auth_login:'Login',
        auth_forgot:'Forgot Password?',auth_create:'Create Account',auth_or:'or',
        auth_google:'Continue with Google',
        reg_title:'Create Account',reg_name_ph:'Full name',reg_email_ph:'Email address',
        reg_phone_ph:'Phone number',reg_pass_ph:'Password (min 6 chars)',reg_btn:'Create Account',
        reg_back:'Back to Login',
        fp_title:'Reset Password',fp_desc:'Enter your email to receive a reset link',
        fp_email_ph:'Your email address',fp_send:'Send Reset Link',fp_back:'Back to Login',
        // Mess Selector
        ms_title:'Your Messes',ms_subtitle:'Select a mess or create a new one',ms_no_mess:'No messes yet',
        ms_create_title:'Create New Mess',ms_name_ph:'Mess Name',ms_addr_ph:'Address (optional)',
        ms_create_btn:'Create Mess',ms_join_title:'Join Existing Mess',ms_code_ph:'6-digit Code',
        ms_join_btn:'Join Mess',ms_code_hint:'Ask your mess admin for the code',ms_signout:'Sign Out',ms_delete_account:'Delete Account',
        // Delete Account
        da_title:'Delete Account',da_confirm_text:'This will permanently delete your account and all data. Type DELETE to confirm:',
        da_confirm:'Confirm',da_cancel:'Cancel',
        // Contact Developer
        cd_title:'Contact Developer',cd_role:'Developer of Mess Manager',
        cd_whatsapp:'WhatsApp',cd_email:'Email',cd_github:'GitHub',cd_facebook:'Facebook',
        // Generic
        gen_loading:'Loading...',gen_cancel:'Cancel',gen_save:'Save',gen_delete:'Delete',
    },

    t(key) { return this._translations[key] || key; },

    applyLanguage() {
        const lang = localStorage.getItem('mess_lang') || 'en';
        document.documentElement.lang = lang === 'bn' ? 'bn' : 'en';
        document.documentElement.setAttribute('data-lang', lang);
        document.querySelectorAll('[data-lang-key]').forEach(el => {
            const key = el.getAttribute('data-lang-key');
            const text = this._translations[key];
            if (text) el.textContent = lang === 'bn' ? this._bnText(key) : text;
        });
        document.querySelectorAll('[data-lang-ph]').forEach(el => {
            const key = el.getAttribute('data-lang-ph');
            const text = this._translations[key];
            if (text) el.placeholder = lang === 'bn' ? this._bnText(key) : text;
        });
        if (this._elecCfg) { try { this.applyElectricityCard(); } catch (e) {} }
    },

    _bnText(key) {
        const map = {
            // Nav
            nav_dashboard:'ড্যাশবোর্ড',nav_mess:'মেস',nav_expense:'খরচ',nav_meal:'খাবার',nav_money:'জমা',nav_settings:'সেটিংস',
            // Dashboard
            dash_greet_morning:'সুপ্রভাত',dash_greet_afternoon:'শুভ অপরাহ্ন',dash_greet_evening:'শুভ সন্ধ্যা',
            dash_share:'শেয়ার',dash_manager:'ম্যানেজার',dash_current_month:'মাস',dash_notice:'নোটিশ',
            dash_notice_preview:'পুরো বাড়ির জন্য একটি নোটিশ দিন',dash_today:'আজ',dash_breakfast:'সকালের নাস্তা',dash_lunch:'দুপুরের খাবার',dash_dinner:'রাতের খাবার',
            dash_meal:'খাবার',dash_deposit:'জমা',dash_meal_deposit:'খাবার জমা',dash_util_deposit:'ইউটিলিটি জমা',dash_balance:'ব্যালেন্স',dash_expense_per_meal:'প্রতি খাবারে খরচ',
            dash_utility:'ইউটিলিটি',dash_expense_per_utility:'প্রতি ইউটিলিটিতে খরচ',dash_analyse:'বিশ্লেষণ',
            dash_electricity:'বিদ্যুৎ',dash_view_details:'বিস্তারিত দেখুন',
            dash_meal_summary:'খাবার সারসংক্ষেপ',dash_util_others:'ভাড়া, ইউটিলিটি ও অন্যান্য',
            dash_table_name:'নাম',dash_table_total:'মোট',dash_table_expense:'খরচ (৳)',dash_table_deposit:'জমা (৳)',dash_table_balance:'ব্যালেন্স (৳)',dash_ms_deposit:'জমা (৳)',dash_ms_balance:'ব্যালেন্স (৳)',
            dash_table_rent:'ভাড়া (৳)',dash_table_cook:'খালার বিল (৳)',dash_table_util_others:'ইউটিলিটি (৳)',dash_no_data:'কোনো তথ্য নেই',
            // Expense Today
            dt_title:'আজকের খরচ',dt_banner:'আজকের খরচ',dt_nobody:'কেউ নিয়োগ করা হয়নি',
            dt_unassigned:'নিয়োগবিহীন তারিখ',dt_all_assigned:'সব তারিখ নিয়োগ করা হয়েছে',dt_day:'দিন',
            dt_no_dates:'এখনো কোনো তারিখ নেই — সম্পাদনায় ক্লিক করে নিয়োগ করুন',dt_no_members:'কোনো সদস্য নেই',
            // Mess Management
            mm_title:'মেস ব্যবস্থাপনা',mm_leave:'ছাড়ুন',mm_my_mess:'আমার মেস',mm_mess_id:'মেস আইডি',mm_edit:'সম্পাদনা',
            mm_tab_members:'সদস্যরা',mm_tab_peoples:'পিপল',mm_tab_perms:'অনুমতি',
            mm_members_info:'প্রতিটি সদস্যের খাবার, খরচ ও ব্যালেন্স হিসাব রাখা হয়। যারা এখানে খায় তাদের সবাইকে যোগ করুন — তাদের অ্যাপ লাগবে না।',
            mm_add_member:'সদস্যের নাম লিখুন',mm_add:'যোগ',mm_add_hint:'অনন্য নাম; শুধু অক্ষর, সংখ্যা ও স্পেস (যেমন Ziad1, Ziad2)',
            mm_total:'মোট সদস্য',mm_no_members:'এখনো কোনো সদস্য নেই',
            mm_peoples_info:'যাদের অ্যাপ আছে এবং এই মেসে যোগ দিয়েছে। যোগ দিলে কেউ খাবার তালিকায় যোগ হয় না — সদস্যদের মধ্যে যোগ করুন।',
            mm_no_peoples:'এখনো কোনো পিপল যোগ দেয়নি',mm_role_manager:'ম্যানেজার',mm_role_you:'আপনি',
            mm_perms_info:'প্রতিটি মানুষ কী করতে পারবে — খরচ, জমা, খাবার ও তালিকা পরিচালনা। শুধু যোগ দেওয়া মানুষ এখানে দেখা যায়; যারা অ্যাপ খোলেনি তাদের অনুমতি দেওয়ার কিছু নেই।',
            mm_perms_manager_note:'ম্যানেজার সবসময় সব অনুমতি পান।',
            mm_perm_add_expense:'খরচ পরিচালনা',mm_perm_manage_money:'জমা পরিচালনা',mm_perm_manage_meals:'খাবার পরিচালনা',
            mm_perm_manage_perms:'অনুমতি পরিচালনা',mm_perm_manage_people:'পিপল ও সদস্য পরিচালনা',
            mm_no_perms:'অনুমতি দেওয়ার জন্য কোনো পিপল নেই',
            mm_sub:'সদস্য, অনুমতি এবং আপনার মেস কোড।',me_sub:'প্রতিদিন সদস্যদের খাবারের হিসাব।',
            el_sub:'এই মাসের সব খাবার ও ইউটিলিটি খরচ।',mm2_sub:'প্রতিটি সদস্যের জমা ও ব্যালেন্স।',
            // Meal Entry
            me_title:'খাবার রেকর্ড',me_current_month:'মাস:',me_view:'দেখুন',
            me_breakfast:'সকালের নাস্তা',me_lunch:'দুপুরের খাবার',me_dinner:'রাতের খাবার',me_add:'যোগ',
            me_no_members:'কোনো সদস্য নেই',me_error:'লোড হচ্ছে না',
            // Add Meal
            am_title:'খাবার যোগ',am_select_date:'খাবারের তারিখ নির্বাচন করুন',am_set_counts:'সদস্যদের খাবার সংখ্যা নির্ধারণ করুন',
            am_add_meal:'যোগ',am_total:'মোট:',am_breakfast:'সকালের নাস্তা',am_lunch:'দুপুরের খাবার',am_dinner:'রাতের খাবার',
            am_no_members:'কোনো সদস্য নেই',
            // Meal Records
            mr_title:'খাবার ইতিহাস',mr_current_month:'মাস:',mr_loading:'লোড হচ্ছে...',
            mr_no_edits:'এই মাসে কোনো খাবার সম্পাদনা নেই',mr_removed_by:'সরানো হয়েছে:',mr_added_by:'যোগ করেছে:',
            mr_meals:'খাবার',mr_removed:'সরানো হয়েছে',mr_added:'যোগ হয়েছে',mr_error:'লোড হচ্ছে না',
            // Expense List
            el_title:'খরচ তালিকা',el_current_month:'মাস:',
            el_tab_meal:'খাবার',el_tab_utility:'ভাড়া, ইউটিলিটি ও অন্যান্য',el_add:'যোগ',
            el_no_items:'এই মাসে কোনো খরচ নেই',el_item:'আইটেম',el_money_from:'যিনি দিয়েছেন',el_total:'মোট',
            el_divided_to:'ভাগ করা হয়েছে',el_each:'প্রতি',el_delete:'মুছুন',el_edit:'সম্পাদনা',
            el_each_label:'প্রতি',el_members:'সদস্য',
            // Money Management
            mm2_title:'সদস্যদের জমা',mm2_current_month:'মাস:',
            mm2_tab_meal:'খাবার',mm2_tab_utility:'ভাড়া, ইউটিলিটি ও অন্যান্য',mm2_add:'যোগ',
            mm2_no_deposits:'এই মাসে কোনো জমা নেই',mm2_money_from:'যিনি জমা দিয়েছেন',mm2_amount:'পরিমাণ',
            mm2_delete:'মুছুন',mm2_edit:'সম্পাদনা',
            // Add Expense
            ae_title:'খরচ যোগ',ae_tab_meal:'খাবার',ae_tab_utility:'ভাড়া, ইউটিলিটি ও অন্যান্য',
            ae_money_from:'টাকা দিয়েছে:',ae_manager:'ম্যানেজার',ae_done_by:'করেছে:',
            ae_item_name:'আইটেমের নাম',ae_expense:'খরচ',ae_add_another:'আরেকটি আইটেম যোগ',
            ae_add_from_text:'টেক্সট থেকে যোগ',
            ae_ft_hint:'প্রতি লাইনে একটি আইটেম লিখুন অথবা কমা দিয়ে আলাদা করুন: নাম · পরিমাণ+একক · খরচ। পরিমাণ ও একক ঐচ্ছিক। উদাহরণ: চাল 5kg 300, ডাল 100',
            ae_hint:'প্রতিটি আইটেম আলাদা লাইনে যোগ করুন। বিশ্লেষণ পৃষ্ঠায় দেখা যাবে কোন আইটেম সবচেয়ে বেশি খরচ হয়েছে।',
            ae_type:'ধরন:',ae_rent:'ভাড়া',ae_electricity:'বিদ্যুৎ',ae_wifi:'ওয়াইফাই',ae_others:'অন্যান্য',
            ae_total_bill:'মোট বিল',ae_expense_from:'খরচ থেকে:',ae_divided_to:'ভাগ করা হয়েছে:',
            ae_select_all:'সব নির্বাচন',ae_selected:'নির্বাচিত',ae_footer_hint:'মোট',ae_select_date:'খরচের তারিখ নির্বাচন করুন',
            // Add Deposit
            ad_title:'জমা যোগ',ad_tab_meal:'খাবার',ad_tab_utility:'ভাড়া, ইউটিলিটি ও অন্যান্য',
            ad_money_from:'টাকা দিয়েছে:',ad_amount:'পরিমাণ লিখুন',ad_select_date:'ডিপোজিটের তারিখ নির্বাচন করুন',
            // Deleted Expenses
            de_title:'মুছে ফেলা খরচ',de_current_month:'মাস:',de_loading:'লোড হচ্ছে...',
            de_no_items:'এই মাসে কোনো মুছে ফেলা খরচ নেই',de_deleted_by:'মুছে ফেলেছে:',
            de_utility:'ভাড়া, ইউটিলিটি ও অন্যান্য',de_meal:'খাবার',
            de_expense:'খরচ:',de_orig_added_by:'মূলত যোগ করেছে:',de_error:'লোড হচ্ছে না',
            // Deleted Transactions
            dt2_title:'মুছে ফেলা লেনদেন',dt2_loading:'লোড হচ্ছে...',
            dt2_no_items:'এই মাসে কোনো মুছে ফেলা জমা নেই',dt2_deleted_by:'মুছে ফেলেছে:',
            // Notice Board
            nb_title:'নোটিশ বোর্ড',nb_empty:'বোর্ড খালি',nb_empty_desc:'একটি নোটিশ দিন এবং বাড়ির সবাইকে জানানো হবে।',
            nb_pin:'নোটিশ দিন',nb_modal_title:'নোটিশ দিন',nb_notice_label:'পুরো বাড়ির জন্য নোটিশ',
            nb_placeholder:'এখানে নোটিশ লিখুন...',nb_pin_btn:'দিন',
            // Bazar Note
            bn_title:'বাজার নোট',bn_anyone_can:'যেকোনো বাজার নোটে যোগ করতে পারে',
            bn_anyone_go:'যেকোনো বাজারে যেতে পারে — বাজার এন্ট্রি ছাড়াও',
            bn_draft:'বাড়ির যা প্রয়োজন তা লিখে রাখুন। এটি একটি খসড়া — যোগ ও মুছে ফেলুন।',
            bn_bazar_mode:'বাজার মোডে এই তালিকা যাবে। কেনাকাটার সময় দাম ভরে দিন।',
            bn_placeholder:'আমাদের কী লাগে?',bn_go_bazar:'বাজারে যান',bn_empty_list:'তালিকায় কিছু নেই। যা শেষ হয়ে গেছে তা যোগ করুন।',
            // Menu Today
            mt_title:'আজকের মেনু',mt_dinner_now:'এখন রাতের খাবার',mt_after_8pm:'রাত ৮টার পর',mt_nothing_set:'এখন কিছু নেই',
            mt_tab_upcoming:'আসন্ন মেনু',mt_tab_items:'আইটেম',mt_tab_special:'বিশেষ দিন',
            mt_add:'যোগ',mt_nothing_set_day:'কিছু নেই',mt_today:'আজ',mt_items_shared:'সব মেনুতে ব্যবহৃত আইটেম',
            mt_no_items:'এখনো কোনো আইটেম নেই',mt_special_days:'নির্দিষ্ট তারিখের বিশেষ মেনু',mt_add_special:'বিশেষ দিন যোগ',
            mt_coming_soon:'মেনু ইতিহাস শীঘ্রই আসছে',
            // Analysis
            an_title:'বিশ্লেষণ',an_month:'মাস',an_current_month:'মাস:',an_tab_meal:'খাবার',an_tab_utility:'ইউটিলিটি',
            an_total_meals:'মোট খাবার',an_meal_bazar:'খাবার বাজার',an_members:'সদস্য',
            an_expense_per_meal:'প্রতি খাবারে খরচ',an_bazar:'বাজার',an_meals_label:'খাবার',
            an_member_balances:'সদস্যদের ব্যালেন্স',an_credit_hint:'সবুজ = বাকি আছে · লাল = দেনা (জমা − খরচ)',
            an_expense_trend:'প্রতি খাবারে খরচের প্রবণতা',an_vs_last_month:'গত মাসের তুলনায়',
            an_costlier:'বেশি খরচ',an_cheaper:'কম খরচ',
            an_meal_share:'সদস্য অনুযায়ী খাবার অংশ',an_who_ate:'কারা কত খেয়েছে',an_meals_count:'খাবার',
            an_bazar_by_day:'দিন অনুযায়ী বাজার',an_spent_across:'পুরো মাসে খরচ',
            an_meals_by_day:'দিন অনুযায়ী খাবার',an_meals_across:'পুরো মাসে খাবার',
            an_top10_bazar:'বাজার খরচের বিবরণ',an_items:'আইটেম',
            an_total_utility:'মোট ইউটিলিটি',an_rent:'ভাড়া',an_other_utility:'অন্যান্য ইউটিলিটি',
            an_util_balance:'ব্যালেন্স',an_collection:'সংগ্রহ',an_spending:'খরচ',
            an_util_credit_hint:'সবুজ = বাকি আছে · লাল = দেনা (ইউটিলিটি জমা − খরচ অংশ)',
            an_util_expense_trend:'প্রতি ইউটিলিটিতে খরচের প্রবণতা',
            an_util_by_day:'দিন অনুযায়ী ইউটিলিটি খরচ',an_util_across:'পুরো মাসে ইউটিলিটি খরচ',
            an_top10_util:'ইউটিলিটি খরচের বিবরণ',
            // Profile
            prof_title:'সেটিংস',
            prof_general:'সাধারণ',
            prof_device_theme:'ডিভাইস থিম',prof_device_theme_hint:'সিস্টেমের সাথে স্বয়ংক্রিয়ভাবে থিম পরিবর্তন করুন',
            prof_oled_theme:'OLED থিম',prof_oled_theme_hint:'চোখের সুবিধার জন্য OLED ব্ল্যাক ব্যাকড্রপ ব্যবহার করুন',
            prof_language:'ভাষা',prof_lang_desc:'আপনার পছন্দের ভাষা নির্বাচন করুন',
            prof_auto_update:'স্বয়ংক্রিয় আপডেট',
            prof_account:'অ্যাকাউন্ট',prof_leave_mess:'মেস ছাড়ুন',prof_logout:'সাইন আউট',prof_reset_pwd:'পাসওয়ার্ড রিসেট',prof_delete:'অ্যাকাউন্ট মুছুন',
            prof_more:'আরও',prof_share_app:'অ্যাপ শেয়ার',prof_get_app:'অ্যান্ড্রয়েড অ্যাপ নিন',prof_about:'অ্যাপ সম্পর্কে',prof_contact:'ডেভেলপারের সাথে যোগাযোগ',
            prof_elec_card:'বিদ্যুৎ কার্ড',prof_manage_elec:'DESCO/NESCO অ্যাকাউন্ট যোগ করুন',
            prof_version:'ভার্সন 1.7.26 (বিল্ড 1111)',
            prof_update:'অ্যাপ আপডেট',prof_update_available:'আপডেট পাওয়া গেছে',prof_download:'ডাউনলোড অ্যাপ',
            // Duty editor
            de_assign_dates:'তারিখ নির্ধারণ',de_yours:'আপনার',de_taken:'নেওয়া হয়েছে (ক্লিক করে নিন)',de_done:'সম্পন্ন',
            // Select Month
            sm_title:'মাস নির্বাচন',sm_ok:'ঠিক আছে',
            // View Settings
            vs_title:'দেখার সেটিংস',vs_select_rows:'টেবিলে কোন খাবার সারি দেখানো হবে তা নির্বাচন করুন:',
            // Edit Expense Modal
            eem_title:'খরচ সম্পাদনা',eem_item_name:'আইটেমের নাম',eem_money_from:'টাকা দিয়েছে',
            eem_date:'তারিখ',eem_expense:'খরচ (৳)',eem_cancel:'বাতিল',eem_save:'সংরক্ষণ',
            // Edit Deposit Modal
            edm_title:'জমা সম্পাদনা',edm_money_from:'টাকা দিয়েছে',edm_date:'তারিখ',
            edm_amount:'পরিমাণ (৳)',edm_category:'ক্যাটাগরি',edm_meal:'খাবার',edm_utility:'ইউটিলিটি',
            edm_cancel:'বাতিল',edm_save:'সংরক্ষণ',
            // Auth
            auth_title:'মেস ম্যানেজার',auth_subtitle:'আপনার মেস সহজে পরিচালনা করুন',
            auth_email_ph:'ইমেইল',auth_pass_ph:'পাসওয়ার্ড',auth_login:'লগইন',
            auth_forgot:'পাসওয়ার্ড ভুলে গেছেন?',auth_create:'অ্যাকাউন্ট তৈরি',auth_or:'অথবা',
            auth_google:'গুগল দিয়ে চালিয়ে যান',
            reg_title:'অ্যাকাউন্ট তৈরি',reg_name_ph:'পুরো নাম',reg_email_ph:'ইমেইল',
            reg_phone_ph:'ফোন নম্বর',reg_pass_ph:'পাসওয়ার্ড (কমপক্ষে ৬ অক্ষর)',reg_btn:'অ্যাকাউন্ট তৈরি',
            reg_back:'লগইনে ফিরুন',
            fp_title:'পাসওয়ার্ড রিসেট',fp_desc:'রিসেট লিঙ্ক পেতে ইমেইল দিন',
            fp_email_ph:'আপনার ইমেইল',fp_send:'রিসেট লিঙ্ক পাঠান',fp_back:'লগইনে ফিরুন',
            // Mess Selector
            ms_title:'আপনার মেস',ms_subtitle:'একটি মেস নির্বাচন করুন বা নতুন তৈরি করুন',ms_no_mess:'এখনো কোনো মেস নেই',
            ms_create_title:'নতুন মেস তৈরি',ms_name_ph:'মেসের নাম',ms_addr_ph:'ঠিকানা (ঐচ্ছিক)',
            ms_create_btn:'মেস তৈরি',ms_join_title:'বিদ্যমান মেসে যোগ দিন',ms_code_ph:'৬ ডিজিট কোড',
            ms_join_btn:'মেসে যোগ দিন',ms_code_hint:'মেস অ্যাডমিনের কাছ থেকে কোড নিন',ms_signout:'সাইন আউট',ms_delete_account:'অ্যাকাউন্ট মুছুন',
            // Delete Account
            da_title:'অ্যাকাউন্ট মুছুন',da_confirm_text:'এটি আপনার অ্যাকাউন্ট ও সব তথ্য মুছে দেবে। DELETE টাইপ করে নিশ্চিত করুন:',
            da_confirm:'নিশ্চিত',da_cancel:'বাতিল',
            // Contact Developer
            cd_title:'ডেভেলপারের সাথে যোগাযোগ',cd_role:'মেস ম্যানেজারের ডেভেলপার',
            cd_whatsapp:'হোয়াটসঅ্যাপ',cd_email:'ইমেইল',cd_github:'গিটহাব',cd_facebook:'ফেসবুক',
            // Generic
            gen_loading:'লোড হচ্ছে...',gen_cancel:'বাতিল',gen_save:'সংরক্ষণ',gen_delete:'মুছুন',
        };
        return map[key] || this._translations[key] || key;
    },

    // Show the last mess from disk before the saved session has been checked.
    // Everything it needs is cached (settings, role, page data), so the first
    // screen costs no network round trip.
    _bootFromCache() {
        try {
            if (this.messId) return false;
            const mid = localStorage.getItem('mess_boot_mess');
            if (!this._validMid(mid)) return false;
            let settings = null;
            try { settings = JSON.parse(localStorage.getItem('mess_settings_' + mid) || 'null'); } catch (e) {}
            if (!settings || !settings.messCode) return false;
            this.messId = mid;
            this.messCode = settings.messCode || null;
            this.messName = settings.messName || 'My Mess';
            this.userRole = localStorage.getItem('mess_role_' + mid) || 'member';
            this._restoreSelMonth();
            this._bootedFromCache = true;
            this._bootMark('cache-app');
            this.showApp();
            return true;
        } catch (e) { return false; }
    },

    // Startup timing: each phase records how long after init() it finished, so
    // a slow step can be found without guessing (App._bootTimes).
    _bootMark(name) {
        try {
            if (!this._bootT0) return;
            const now = (window.performance && performance.now()) || Date.now();
            this._bootTimes = this._bootTimes || [];
            this._bootTimes.push([name, Math.round(now - this._bootT0)]);
        } catch (e) {}
    },
    async init() {
        this._bootT0 = (window.performance && performance.now()) || Date.now();
        this._bootTimes = [];
        this._bootMark('init');
        const splash = document.getElementById('splash-screen');
        const offlineWarn = document.getElementById('offline-warning');
        this._hideSplash = () => {
            if (splash && !splash.classList.contains('hidden')) { splash.classList.add('hidden'); setTimeout(() => splash.remove(), 400); }
        };
        this.applyTheme();
        this._applySafeInsets(10);
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (this.theme === 'system') this.applyTheme(); });
        this.applyLanguage();
        this._applyPlatformRows();
        this._initAddPillDrag();
        this._measureBottomBar();
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => this._measureBottomBar()).catch(() => {});
        this._fixWebViewOnlineFlag();
        this._bootMark('ui');
        if (!navigator.onLine) {
            // Never stop booting on a false "offline": Firebase keeps its own
            // cache on disk, so the session and the last known data can still be
            // restored. The notice clears as soon as the link is confirmed
            // (see _syncConnectivity).
            if (offlineWarn) offlineWarn.style.display = 'block';
        }
        // Non-blocking connectivity probe: boot never waits on the network —
        // a failed probe raises the offline banner once the UI is up, but only
        // when the app and Firebase agree there really is no connection.
        fetch('https://firebasedynamiclinks.googleapis.com/v1', { method: 'HEAD', mode: 'no-cors', cache: 'no-store' })
            .then(() => { this._netProvenAt = Date.now(); this._probeDead = false; try { this._showOnlineStatus(true); } catch (e) {} })
            .catch(() => {
                if (this._online()) return;
                this._probeDead = true;
                try { this._showOnlineStatus(false); } catch (e) {}
            });
        setTimeout(() => { if (splash && !splash.classList.contains('hidden')) this._hideSplash(); }, 5000);
        setTimeout(() => this._cacheDriveFiles(), 2500);
        if (typeof firebaseConfig === 'undefined' || !firebaseConfig.apiKey || firebaseConfig.apiKey === 'YOUR_API_KEY_HERE') {
            this.showScreen('auth-screen');
            document.querySelector('.auth-container').innerHTML = '<div class="auth-header"><div class="auth-logo"><span class="material-icons-round">warning</span></div><h1>Firebase Setup Required</h1><p style="margin-top:12px">Edit <code>firebase-config.js</code></p></div>';
            this._hideSplash();
            return;
        }
        // Asked for in the background: awaiting it delayed the restored session
        // by seconds on a cold start, and the default is LOCAL anyway.
        try { auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {}); } catch (e) {}
        this._bootMark('persist');
        // The on-disk Firebase cache is a nice-to-have: the app keeps its own
        // localStorage copy of every page, so the first screen must not wait on
        // opening IndexedDB. Give it a short window, then carry on without it.
        try {
            await Promise.race([
                db.enablePersistence({ synchronizeTabs: true }).catch(() => {}),
                new Promise(r => setTimeout(r, 600))
            ]);
        } catch (e) {}
        this._bootMark('persistDb');
        try { db.goOnline(); } catch (e) {}
        this._bootMark('db');
        try {
            const _origOnce = firebase.database.Reference.prototype.once;
            firebase.database.Reference.prototype.once = function(...args) {
                return Promise.race([
                    _origOnce.apply(this, args),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('fb-timeout')), 5000))
                ]);
            };
            const _origSet = firebase.database.Reference.prototype.set;
            const _origPush = firebase.database.Reference.prototype.push;
            const _origRemove = firebase.database.Reference.prototype.remove;
            const _origUpdate = firebase.database.Reference.prototype.update;
            const _writeTimeout = (fn) => function(...args) {
                return Promise.race([
                    fn.apply(this, args),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('fb-timeout')), 10000))
                ]);
            };
            firebase.database.Reference.prototype.set = _writeTimeout(_origSet);
            firebase.database.Reference.prototype.remove = _writeTimeout(_origRemove);
            firebase.database.Reference.prototype.update = _writeTimeout(_origUpdate);
        } catch (e) {}
        // Open the last mess from the local copy while Firebase checks the saved
        // session: the splash no longer waits on the network. The auth answer
        // still decides — signed in verifies the membership in the background,
        // signed out lands on the sign-in screen exactly as before.
        this._bootFromCache();
        this._setupConnectivity();
        this._setupAppPullRefresh();
        window.addEventListener('resize', () => {
            this._measureBottomBar();
            const c = document.getElementById('toast-container');
            if (c && c.classList.contains('above-footer')) this._toastPosition(c);
        });
        this.bindEvents();
        this.bindBackButton();
        // Web counterpart of the native app-resume refresh: re-read the Google
        // profile when the tab/window comes back to the foreground.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.currentUser) {
                try { this.refreshUserProfile(); } catch (e) {}
            }
        });
        auth.onAuthStateChanged(async user => {
            if (user) {
                this.currentUser = user;
                this._bootMark('auth');
                // Re-read the Google account (name + Gmail photo) on every app
                // open so a changed picture is never stuck at the sign-in copy.
                try { this.refreshUserProfile(true); } catch (e) {}
                if (this._bootedFromCache) {
                    // The mess is already on screen: only verify it now, plus the
                    // account's own record, both without holding up the UI.
                    this._bootedFromCache = false;
                    try { this._migrateAccountToEmail(); } catch (e) {}
                    const mid = this.messId;
                    if (mid) { try { this.enterMess(mid, { restored: true }); } catch (e) {} }
                    return;
                }
                if (this.messId && document.getElementById('app-screen')?.classList.contains('active')) { this._hideSplash(); return; }
                try { await this._migrateAccountToEmail(); } catch (e) {}
                this._bootMark('migrate');
                this._bootMark('messes');
                this.loadMyMesses();
                const params = new URLSearchParams(window.location.search);
                const joinCode = params.get('join');
                if (joinCode) {
                    setTimeout(() => {
                        const input = document.getElementById('join-mess-code');
                        if (input) { input.value = joinCode.toUpperCase(); this.joinMess(); }
                    }, 1000);
                }
            } else {
                this.currentUser = null;
                this.messId = null;
                this._bootedFromCache = false;
                try { localStorage.removeItem('mess_boot_mess'); } catch (e) {}
                this._stopMessLive();
                this.showScreen('auth-screen');
                this._hideSplash();
            }
        });
    },

    bindEvents() {
        const $ = id => document.getElementById(id);
        const bind = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };
        bind('login-btn', 'click', () => this.emailLogin());
        bind('show-login-btn', 'click', () => this.showScreen('auth-login-screen'));
        bind('show-register-welcome', 'click', () => this.showScreen('auth-register-screen'));
        bind('forgot-password-link', 'click', () => this.showScreen('forgot-screen'));
        bind('google-login-welcome', 'click', () => this.googleLogin());
        bind('google-login-email', 'click', () => this.googleLogin());
        bind('google-register', 'click', () => this.googleLogin());
        bind('show-register-login', 'click', () => this.showScreen('auth-register-screen'));
        bind('back-to-login-login', 'click', () => this.showScreen('auth-login-screen'));
        bind('register-btn', 'click', () => this.emailRegister());
        bind('send-reset-btn', 'click', () => this.sendResetEmail());
        bind('create-mess-btn', 'click', () => this.createMess());
        bind('join-mess-btn', 'click', () => this.joinMess());
        bind('logout-from-setup', 'click', () => auth.signOut());
        bind('delete-account-from-setup', 'click', () => this.deleteAccount());
        const overlay = $('modal-overlay');
        if (overlay) overlay.addEventListener('click', e => { if (e.target === e.currentTarget) this.closeModal(); });
        document.addEventListener('click', e => {
            [['abazar-member-filter', 'abazar-member-dropdown'],
             ['abazar-type-filter', 'abazar-type-dropdown'],
             ['abazar-sort-filter', 'abazar-sort-dropdown'],
             ['abalance-member-filter', 'abalance-member-dropdown'],
             ['abalance-sort-filter', 'abalance-sort-dropdown']].forEach(([f, d]) => {
                const mf = document.getElementById(f);
                const dd = document.getElementById(d);
                if (mf && dd && !mf.contains(e.target)) dd.classList.remove('open');
            });
        });
        this._setupSwipe();
        document.addEventListener('input', e => {
            const el = e.target;
            if (el.tagName === 'INPUT' && el.type === 'number' && /[\u09E6-\u09EF]/.test(el.value)) {
                const pos = el.selectionStart;
                el.value = this._toEnDigits(el.value);
                el.setSelectionRange(pos, pos);
            }
        });
        /* Item-name suggestion popup: open while typing, close on leave. */
        document.addEventListener('input', e => {
            const el = e.target;
            if (el && el.dataset && el.dataset.nameList) this.nameSuggestShow(el);
        });
        document.addEventListener('focusin', e => {
            const el = e.target;
            if (el && el.dataset && el.dataset.nameList && !this._skipSuggestFocus) {
                this.nameSuggestShow(el);
                /* Re-place the list after the keyboard finishes opening. */
                [120, 300, 550].forEach(ms => setTimeout(() => {
                    if (this._nameSuggestInput === el) { this._nameSuggestMakeRoom(el); this.nameSuggestPosition(); }
                }, ms));
            }
        });
        document.addEventListener('keydown', e => {
            const el = e.target;
            if (el && el.dataset && el.dataset.nameList && e.key === 'Escape') this.nameSuggestHide();
        });
        document.addEventListener('pointerdown', e => {
            const box = document.getElementById('bz-name-suggest');
            const el = e.target;
            if (box && !box.contains(el) && !(el && el.dataset && el.dataset.nameList)) this.nameSuggestHide();
        }, true);
        document.addEventListener('scroll', () => this.nameSuggestPosition(), true);
        window.addEventListener('resize', () => this.nameSuggestPosition());
        /* The phone keyboard changes the visible area when it opens or closes. */
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', () => this.nameSuggestPosition());
            window.visualViewport.addEventListener('scroll', () => this.nameSuggestPosition());
        }
    },

    _setupSwipe() {
        const navPages = ['dashboard','members','bazaar','meals','balance','profile'];
        const tabPages = ['members'];
        let startX = 0, startY = 0, swiping = false;
        const appScreen = document.getElementById('app-screen');
        if (!appScreen) return;
        appScreen.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return;
            const t = e.touches[0];
            const el = e.target;
            if (el.closest('.ameal-grid-scroll') || el.closest('.aflat-tabs') || el.closest('.aflat-tab-content') || el.closest('input') || el.closest('button') || el.closest('.aflat-add-row')) return;
            startX = t.clientX; startY = t.clientY; swiping = true;
        }, { passive: true });
        appScreen.addEventListener('touchend', e => {
            if (!swiping) return;
            swiping = false;
            const t = e.changedTouches[0];
            const dx = t.clientX - startX;
            const dy = t.clientY - startY;
            if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx) * 0.75) return;
            const idx = navPages.indexOf(this.currentPage);
            if (idx === -1) return;
            if (dx < 0 && idx < navPages.length - 1) this.navigate(navPages[idx + 1]);
            else if (dx > 0 && idx > 0) this.navigate(navPages[idx - 1]);
        }, { passive: true });
    },

    showScreen(id) {
        try { this.nameSuggestHide(); } catch (e) {}
        document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
        document.getElementById(id).classList.add('active');
        const nav = document.getElementById('bottom-nav');
        if (nav) nav.classList.toggle('hidden-nav', id !== 'app-screen');
        if (id === 'mess-select-screen') this._showMessAccount();
        const resolved = (this.theme === 'system') ? (this._isSystemDark() ? 'oled' : 'light') : this.theme;
        const isOled = resolved === 'oled';
        this._setSystemBars(isOled ? '#0a0a0a' : '#f2f4f8', isOled ? '#ffffff' : '#14181f');
    },

    _showMessAccount() {
        const el = document.getElementById('mess-select-account');
        if (!el) return;
        const email = (this.currentUser && this.currentUser.email) || '';
        el.textContent = email ? `Signed in as ${email}` : '';
    },

    bindBackButton() {
        this._pageHistory = [];
        this._lastBackToast = 0;
        this._overlayPushed = false;
        this._skipPopNav = false;
        // Popup <-> history bridge: while any popup (modal / About-Contact dialog)
        // is open we own one history entry, so the browser's back button closes
        // the popup instead of navigating the page behind it.
        const isOverlayOpen = () => {
            const dlg = document.getElementById('dlg');
            const modal = document.getElementById('modal-overlay');
            return !!((dlg && !dlg.hidden) || (modal && modal.classList.contains('active')));
        };
        const closeTopOverlay = () => {
            const dlg = document.getElementById('dlg');
            if (dlg && !dlg.hidden) { this.closeDialog(); return true; }
            const modal = document.getElementById('modal-overlay');
            if (modal && modal.classList.contains('active')) { this.closeModal(); return true; }
            return false;
        };
        const syncOverlayHistory = () => {
            const open = isOverlayOpen();
            if (open && !this._overlayPushed) {
                this._overlayPushed = true;
                try { history.pushState({ mmOverlay: 1 }, ''); } catch (e) { this._overlayPushed = false; }
            } else if (!open && this._overlayPushed) {
                // closed from the UI: consume our entry so history stays aligned
                this._overlayPushed = false;
                this._skipPopNav = true;
                try { history.back(); } catch (e) { this._skipPopNav = false; }
            }
        };
        try {
            const mo = document.getElementById('modal-overlay');
            const dlg = document.getElementById('dlg');
            if (mo && window.MutationObserver) new MutationObserver(syncOverlayHistory).observe(mo, { attributes: true, attributeFilter: ['class'] });
            if (dlg && window.MutationObserver) new MutationObserver(syncOverlayHistory).observe(dlg, { attributes: true, attributeFilter: ['hidden'] });
        } catch (e) { /* observers are an enhancement only */ }
        this._syncOverlayHistory = syncOverlayHistory;
        window.addEventListener('popstate', (e) => {
            if (this._skipPopNav) { this._skipPopNav = false; return; }
            if (this._overlayPushed) {
                this._overlayPushed = false;
                if (closeTopOverlay()) return;
            } else if (isOverlayOpen()) {
                if (closeTopOverlay()) return;
            }
            if (!document.getElementById('app-screen')?.classList.contains('active')) return;
            if (e.state && e.state.page) {
                this._fromPopstate = true;
                this.navigate(e.state.page);
            } else if (this._pageHistory.length) {
                const prev = this._pageHistory.pop();
                this._fromPopstate = true;
                this.navigate(prev);
            } else if (this.currentPage && this.currentPage !== 'dashboard') {
                this.navigate('dashboard');
            }
        });
        const hwBack = () => {
            const now = Date.now();
            if (this._hwBackAt && now - this._hwBackAt < 200) return;
            this._hwBackAt = now;
            if (document.getElementById('bz-overlay')) { this.bzClose(); return; }
            // Forced update dialog: closeDialog() is a no-op while
            // _updatingForUpdate is set, so back does nothing there.
            if (document.getElementById('dlg') && !document.getElementById('dlg').hidden) { this.closeDialog(); return; }
            const modal = document.getElementById('modal-overlay');
            if (modal && modal.classList.contains('active')) { this.closeModal(); return; }
            const appActive = document.getElementById('app-screen')?.classList.contains('active');
            const authActive = document.getElementById('auth-screen')?.classList.contains('active');
            const messActive = document.getElementById('mess-select-screen')?.classList.contains('active');
            if (appActive) {
                if (this.currentPage && this.currentPage !== 'dashboard') {
                    this._fromPopstate = true;
                    if (this._pageHistory.length) {
                        const prev = this._pageHistory.pop();
                        this.navigate(prev);
                    } else {
                        this.navigate('dashboard');
                    }
                } else if (this.currentPage === 'dashboard') {
                    const now = Date.now();
                    if (now - this._lastBackToast < 2000) {
                        try { navigator.app?.exitApp?.(); } catch (e) {}
                        try { window.close(); } catch (e) {}
                    } else {
                        this._lastBackToast = now;
                        this.toast('Press back again to exit', 'info');
                    }
                }
            } else if (authActive) {
                // from welcome screen - do nothing (stay or exit)
            } else if (document.getElementById('auth-login-screen')?.classList.contains('active')) {
                this.showScreen('auth-screen');
            } else if (document.getElementById('auth-register-screen')?.classList.contains('active')) {
                this.showScreen('auth-screen');
            } else if (document.getElementById('forgot-screen')?.classList.contains('active')) {
                this.showScreen('auth-login-screen');
            } else if (messActive) {
                this.signOut();
            }
        };
        try {
            if (window.Capacitor?.Plugins?.App) {
                window.Capacitor.Plugins.App.addListener('backButton', hwBack);
            }
        } catch (e) { /* not running in Capacitor */ }
        try {
            if (window.Capacitor?.Plugins?.App) {
                window.Capacitor.Plugins.App.addListener('appStateChange', (state) => {
                    if (state.isActive && this.currentUser && this.messId) {
                        // Resume: keep whatever page is open, just refresh it. A
                        // month that rolled over while the app was away starts
                        // on the new month.
                        this._syncSelMonthToNow();
                        this._resuming = true;
                        try { this.showApp(); } finally { this._resuming = false; }
                        this._watchMessLive();
                        // App Store-style resume refresh: re-read the Gmail photo.
                        try { this.refreshUserProfile(); } catch (e) {}
                        this.loadDashboard();
                        this._cacheDriveFiles();
                        this._applySafeInsets(10);
                    }
                });
            }
        } catch (e) { /* not running in Capacitor */ }
    },

    async emailLogin() {
        const email = document.getElementById('login-email').value.trim(), pass = document.getElementById('login-password').value;
        if (!email || !pass) { this.toast('Fill all fields', 'error'); return; }
        const btn = document.getElementById('login-btn'); btn.textContent = 'Logging in...'; btn.disabled = true;
        try { await auth.signInWithEmailAndPassword(email, pass); }
        catch (e) {
            let m = e.message;
            if (e.code === 'auth/user-not-found') {
                m = 'No account found with this email. Please sign up first.';
            } else if (e.code === 'auth/wrong-password' || e.code === 'auth/invalid-credential') {
                // Firebase reports auth/invalid-credential for BOTH a wrong password and an
                // unknown email, and fetchSignInMethodsForEmail() returns an empty list when
                // Email Enumeration Protection is enabled. So only a positive lookup may say
                // "no account" / "wrong password"; otherwise stay neutral.
                try {
                    const methods = await auth.fetchSignInMethodsForEmail(email);
                    if (methods && methods.includes('google.com')) m = 'This account was created with Google. Tap "Continue with Google" to sign in.';
                    else if (methods && methods.length) m = 'Incorrect password. Please try again.';
                    else m = 'Incorrect email or password. Please try again.';
                } catch (e2) { m = 'Incorrect email or password. Please try again.'; }
            }
            this.toast(m, 'error');
        }
        finally { btn.textContent = 'Login'; btn.disabled = false; }
    },

    async emailRegister() {
        const name = document.getElementById('reg-name').value.trim(), email = document.getElementById('reg-email').value.trim(), phone = document.getElementById('reg-phone').value.trim(), pass = document.getElementById('reg-password').value;
        if (!name || !email || !pass) { this.toast('Fill name, email, password', 'error'); return; }
        if (pass.length < 6) { this.toast('Password min 6 chars', 'error'); return; }
        const btn = document.getElementById('register-btn'); btn.textContent = 'Creating...'; btn.disabled = true;
        try {
            const c = await auth.createUserWithEmailAndPassword(email, pass);
            await c.user.updateProfile({ displayName: name });
            try { await db.ref(`users/${this._keyFor(c.user)}`).set({ name, email, phone, createdAt: Date.now() }); } catch (e) { /* created on next sign-in */ }
        }
        catch (e) { let m = e.message; if (e.code === 'auth/email-already-in-use') m = 'Already registered'; this.toast(m, 'error'); }
        finally { btn.textContent = 'Create Account'; btn.disabled = false; }
    },

    async googleLogin() {
        const btn = document.querySelector('.screen.active .btn-auth-google, .screen.active .btn-google') || document.getElementById('google-login-welcome');
        const orig = btn ? btn.innerHTML : '';
        btn.innerHTML = '<span class="material-icons-round" style="animation:spin 1s linear infinite">refresh</span> Connecting...'; btn.disabled = true;
        try {
            if (window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) {
                const { GoogleAuth } = Capacitor.Plugins;
                await GoogleAuth.initialize({ clientId: '714155755588-psvicqsasbnb6j2flmfqg9ttd60h9o3a.apps.googleusercontent.com', scopes: 'profile,email', grantOfflineAccess: true });
                const result = await GoogleAuth.signIn();
                const idToken = result.authentication?.idToken || result.idToken;
                if (!idToken) { this.toast('Google login failed: no ID token received', 'error'); return; }
                const credential = firebase.auth.GoogleAuthProvider.credential(idToken);
                const c = await auth.signInWithCredential(credential);
                const s = await db.ref(`users/${this._keyFor(c.user)}`).once('value');
                if (!s.exists()) { try { await db.ref(`users/${this._keyFor(c.user)}`).set({ name: c.user.displayName, email: c.user.email, createdAt: Date.now() }); } catch (e) { /* created on next sign-in */ } }
            } else {
                const p = new firebase.auth.GoogleAuthProvider();
                const c = await auth.signInWithPopup(p);
                const s = await db.ref(`users/${this._keyFor(c.user)}`).once('value');
                if (!s.exists()) { try { await db.ref(`users/${this._keyFor(c.user)}`).set({ name: c.user.displayName, email: c.user.email, createdAt: Date.now() }); } catch (e) { /* created on next sign-in */ } }
            }
        }
        catch (e) {
            console.error('Google login error:', JSON.stringify(e));
            const msg = (e.message || '') + ' ' + (e.details || '') + ' ' + (e.code || '');
            let m = e.message || e.details || 'Unknown error';
            if (e.code === 'auth/popup-closed-by-user') m = 'Cancelled';
            else if (e.code === 'auth/invalid-credential') m = 'Invalid credentials - check Firebase config';
            else if (e.code === 'auth/user-disabled') m = 'Account disabled';
            else if (e.code === 'auth/account-exists-with-different-credential') m = 'Account exists with different login method';
            else if (msg.includes('12500')) m = 'Google Sign-In config error (status 12500)';
            else if (msg.includes('12501')) m = 'Google Sign-In cancelled';
            else if (msg.includes('12502')) m = 'Sign-in already in progress';
            else if (msg.includes('10') || msg.includes('DEVELOPER_ERROR')) m = 'Developer error - SHA-1 or client ID mismatch';
            else if (msg.includes('7')) m = 'Network error';
            this.toast(m + ' [' + (e.code || e.details || '') + ']', 'error');
        }
        finally { btn.innerHTML = orig; btn.disabled = false; }
    },

    async handleRedirectResult() {
        try {
            const result = await auth.getRedirectResult();
            if (result && result.user) {
                const s = await db.ref(`users/${this._keyFor(result.user)}`).once('value');
                if (!s.exists()) await db.ref(`users/${this._keyFor(result.user)}`).set({ name: result.user.displayName, email: result.user.email, createdAt: Date.now() });
            }
        } catch (e) { /* ignore */ }
    },

    async sendResetEmail() {
        const email = document.getElementById('reset-email').value.trim();
        if (!email) { this.toast('Enter email', 'error'); return; }
        try { await auth.sendPasswordResetEmail(email); this.toast('Reset link sent!', 'success'); setTimeout(() => this.showScreen('auth-screen'), 2000); }
        catch (e) { this.toast(this.errText(e), 'error'); }
    },

    _validMid(mid) {
        return typeof mid === 'string' && mid.length > 0 && mid !== 'undefined' && mid !== 'null';
    },

    // Members and account records are keyed by e-mail, not by Firebase UID, so a
    // person keeps one record even when the sign-in method (and therefore the
    // uid) changes. Dots are escaped because Realtime Database keys cannot hold
    // them; database.rules.json escapes auth.token.email the same way.
    _emailKey(email) {
        const e = String(email || '').trim().toLowerCase();
        return e ? e.replace(/\./g, '%2E') : '';
    },

    _keyFor(user) {
        return this._emailKey(user && user.email) || (user ? user.uid : '');
    },

    // Key that identifies the signed-in account everywhere in the database.
    // Falls back to the uid for accounts without an e-mail, or while the old
    // uid-based rules are still deployed.
    myKey() {
        if (!this.currentUser) return '';
        if (this._keyMode === 'uid') return this.currentUser.uid;
        return this._keyFor(this.currentUser);
    },

    // Move this account's own record (and its mess list) from the uid key to the
    // e-mail key. If the database still runs the old rules the write is refused
    // and the app keeps using uid keys, so it never breaks mid-migration.
    async _migrateAccountToEmail() {
        if (!this.currentUser) return;
        const uid = this.currentUser.uid;
        const key = this._keyFor(this.currentUser);
        if (!key || key === uid) return;
        // Once this account's record lives under its e-mail key the check would
        // only re-read two nodes and return, which cost the launch over a second.
        const doneKey = 'mess_acct_email_done_' + key;
        try { if (localStorage.getItem(doneKey) === '1') return; } catch (e) {}
        try {
            const [oldSnap, curSnap] = await Promise.all([
                db.ref(`users/${uid}`).once('value'),
                db.ref(`users/${key}`).once('value')
            ]);
            const old = oldSnap.val() || null;
            const cur = curSnap.val() || null;
            if (!old && cur) { try { localStorage.setItem(doneKey, '1'); } catch (e) {} return; }
            const merged = Object.assign({}, old || {}, cur || {});
            merged.name = merged.name || this.currentUser.displayName || '';
            merged.email = this.currentUser.email || merged.email || '';
            if (!merged.createdAt) merged.createdAt = Date.now();
            const oldMesses = (old && old.messes) || {};
            const curMesses = (cur && cur.messes) || {};
            if (Object.keys(oldMesses).length || Object.keys(curMesses).length) {
                merged.messes = Object.assign({}, oldMesses, curMesses);
            }
            if (!merged.currentMess && old && old.currentMess) merged.currentMess = old.currentMess;
            await db.ref(`users/${key}`).set(merged);
            try { localStorage.setItem(doneKey, '1'); } catch (e) {}
            if (old) { try { await db.ref(`users/${uid}`).remove(); } catch (e) { /* keep legacy copy */ } }
        } catch (e) {
            // Only the old rules should switch us back: a network hiccup must not.
            const code = String((e && e.code) || '');
            if (code.indexOf('PERMISSION_DENIED') !== -1 || code.indexOf('permission-denied') !== -1) {
                this._keyMode = 'uid';
            }
        }
    },

    // Background half of the automatic mess restore (see enterMess): the app is
    // already on screen, so this only has to notice a membership that is gone
    // or a role that changed.
    async _verifyRestoredMember(mid, check) {
        try {
            const self = await check;
            if (this.messId !== mid) return;
            if (!self) {
                try { localStorage.removeItem('mess_last_' + this.myKey()); } catch (e3) {}
                try { localStorage.removeItem('mess_boot_mess'); } catch (e3) {}
                try { await db.ref(`users/${this.myKey()}/messes/${mid}`).remove(); } catch (e2) {}
                try { await db.ref(`users/${this.myKey()}/currentMess`).remove(); } catch (e2) {}
                this._userMessesCacheUpdate(mid, null);
                this.toast('You are no longer a member of this mess', 'error');
                this.messId = null;
                this._stopMessLive();
                return this.loadMyMesses();
            }
            const role = self.row.role || 'member';
            if (role !== this.userRole) {
                this.userRole = role;
                try { localStorage.setItem(`mess_role_${mid}`, role); } catch (e2) {}
            }
            if (role === 'admin') {
                try { await this._migrateMessToEmailKeys(mid); } catch (e2) {}
            }
        } catch (e) {}
    },

    // This account's member row for a mess. Rows written by older versions are
    // keyed by uid; adopt such a row under the e-mail key when it is found.
    async _selfMemberRow(mid) {
        if (!this.currentUser) return null;
        const key = this.myKey();
        const uid = this.currentUser.uid;
        try {
            const snap = await db.ref(`messes/${mid}/members/${key}`).once('value');
            if (snap.exists()) return { key, row: snap.val() || {} };
        } catch (e) { /* fall through to the legacy row */ }
        if (!key || key === uid) return null;
        try {
            const legacy = await db.ref(`messes/${mid}/members/${uid}`).once('value');
            if (!legacy.exists()) return null;
            const row = legacy.val() || {};
            try {
                await db.ref(`messes/${mid}/members/${key}`).set({
                    name: row.name || this.currentUser.displayName || 'Member',
                    email: this.currentUser.email || row.email || '',
                    role: row.role || 'member',
                    status: row.status || 'active',
                    joinedAt: row.joinedAt || Date.now()
                });
            } catch (e) {
                return { key: uid, row };
            }
            return { key, row };
        } catch (e) { return null; }
    },

    // One-time conversion of a mess's member rows and their permissions from uid
    // keys to e-mail keys. Duplicate rows for one e-mail are merged (manager wins,
    // active wins); name-only members (member_…) are left alone.
    async _migrateMessToEmailKeys(mid) {
        if (!mid || !this.currentUser) return;
        this._migratedMesses = this._migratedMesses || {};
        if (this._migratedMesses[mid]) return;
        this._migratedMesses[mid] = true;
        try {
            const [mSnap, pSnap] = await Promise.all([
                db.ref(`messes/${mid}/members`).once('value'),
                db.ref(`messes/${mid}/permissions`).once('value')
            ]);
            const members = mSnap.val() || {};
            const perms = pSnap.val() || {};
            const updates = {};
            for (const [key, m] of Object.entries(members)) {
                if (!m || !m.email) continue;
                const target = this._emailKey(m.email);
                if (!target || target === key) continue;
                const existing = members[target] || {};
                const merged = Object.assign({}, existing, m);
                merged.role = (existing.role === 'admin' || m.role === 'admin') ? 'admin' : (m.role || existing.role || 'member');
                merged.status = (existing.status === 'active' || m.status === 'active' || !m.status) ? 'active' : (m.status || existing.status);
                merged.email = this.currentUser.email && this._emailKey(this.currentUser.email) === target ? this.currentUser.email : (m.email || existing.email);
                merged.joinedAt = Math.min(existing.joinedAt || Infinity, m.joinedAt || Infinity);
                if (!isFinite(merged.joinedAt)) merged.joinedAt = Date.now();
                if (!merged.name) merged.name = m.name || existing.name || 'Member';
                updates[`messes/${mid}/members/${target}`] = merged;
                updates[`messes/${mid}/members/${key}`] = null;
                const pNew = perms[target] || {};
                const pOld = perms[key] || {};
                if (Object.keys(pOld).length) updates[`messes/${mid}/permissions/${target}`] = Object.assign({}, pOld, pNew);
                if (perms[key]) updates[`messes/${mid}/permissions/${key}`] = null;
            }
            if (!Object.keys(updates).length) return;
            await db.ref().update(updates);
        } catch (e) { this._migratedMesses[mid] = false; }
    },

    async loadMyMesses() {
        if (!this.currentUser) return;
        // Signing back in opens the mess this account joined last time instead
        // of the create/join page. The stored id is only a shortcut: enterMess()
        // still verifies the membership and drops the hint when it no longer
        // applies, so it can never lock an account out of joining elsewhere.
        let lastMid = null;
        try { lastMid = localStorage.getItem('mess_last_' + this.myKey()); } catch (e) {}
        if (!this.messId && lastMid && this._validMid(lastMid) && this._lastRestoreMid !== lastMid) {
            this._lastRestoreMid = lastMid;
            this.enterMess(lastMid, { restored: true });
            return;
        }
        const cacheKey = `user_messes_${this.currentUser.uid}`;
        let data = {};
        try { data = JSON.parse(localStorage.getItem(cacheKey) || '{}'); } catch (e) {}
        const offline = this._offline();
        const hasCache = Object.keys(data).length > 0;
        if (!offline) {
            if (hasCache) {
                // Cache-first: enter instantly, then refresh membership in the
                // background and re-run only if the mess list actually changed.
                const sig = o => JSON.stringify(Object.keys(o).sort().map(k => [k, (o[k] || {}).role]));
                db.ref(`users/${this.myKey()}/messes`).once('value').then(snap => {
                    const fresh = snap.val() || {};
                    try { localStorage.setItem(cacheKey, JSON.stringify(fresh)); } catch (e) {}
                    if (sig(fresh) !== sig(data)) this.loadMyMesses();
                }).catch(() => {});
            } else {
                // A cold start's first read can race the socket, so retry before
                // concluding the account has no mess: showing "No mess yet" on a
                // transient failure is what made a joined mess disappear.
                for (let attempt = 0; attempt < 3 && !Object.keys(data).length; attempt++) {
                    try {
                        const snap = await db.ref(`users/${this.myKey()}/messes`).once('value');
                        data = snap.val() || {};
                        try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch (e) {}
                    } catch (e) {
                        await new Promise(r => setTimeout(r, 700));
                    }
                }
            }
        } else if (!hasCache) {
            // Offline with no localStorage copy (first launch or a crash before
            // the join was cached): Firebase still has its own on-disk cache, so
            // read the membership index from there instead of showing
            // "No mess yet" for a mess the user already joined.
            try {
                const snap = await db.ref(`users/${this.myKey()}/messes`).once('value');
                data = snap.val() || {};
                try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch (e) {}
            } catch (e) {}
        }
        // Verify each entry is a real membership; drop phantom entries (e.g. a mess
        // that was deleted, or an old index left over from a previous bug) so they
        // can never block joining/creating a mess.
        if (!offline && Object.keys(data).length) {
            const stale = [];
            for (const mid of Object.keys(data)) {
                try {
                    // Resolves the row by e-mail key, adopting a legacy uid row.
                    const self = await this._selfMemberRow(mid);
                    if (!self) stale.push(mid);
                } catch (e) {
                    if (e && e.code === 'PERMISSION_DENIED') stale.push(mid);
                }
            }
            if (stale.length) {
                stale.forEach(mid => { delete data[mid]; this._userMessesCacheUpdate(mid, null); });
                const patch = {};
                stale.forEach(mid => { patch[`users/${this.myKey()}/messes/${mid}`] = null; });
                patch[`users/${this.myKey()}/currentMess`] = Object.keys(data)[0] || null;
                db.ref().update(patch).catch(() => {});
                try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch (e) {}
            }
        }
        // Sanitize: drop corrupt mess ids (e.g. the literal "undefined") whether they
        // came from the local cache or fresh from the database, and clean the DB entry.
        const badIds = Object.keys(data).filter(k => !this._validMid(k));
        if (badIds.length) {
            badIds.forEach(k => { delete data[k]; });
            try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch (e) {}
            if (!offline) {
                const patch = {};
                badIds.forEach(k => { patch[`users/${this.myKey()}/messes/${k}`] = null; });
                db.ref().update(patch).catch(() => {});
            }
        }
        const ids = Object.keys(data);
        // Enforce one mess per user: if several exist, keep the current/most recent
        // and remove the rest from both the local cache and the database.
        if (ids.length > 1) {
            let keep = this.messId && data[this.messId] ? this.messId : null;
            if (!keep) {
                keep = ids.slice().sort((a, b) => ((data[b] && data[b].joinedAt) || 0) - ((data[a] && data[a].joinedAt) || 0))[0];
            }
            const drop = {};
            ids.forEach(k => {
                if (k === keep) return;
                delete data[k];
                drop[`users/${this.myKey()}/messes/${k}`] = null;
            });
            try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch (e) {}
            if (!offline) { db.ref().update(drop).catch(() => {}); db.ref(`users/${this.myKey()}/currentMess`).set(keep).catch(() => {}); }
        }
        const finalIds = Object.keys(data);
        // The account may be a re-created sign-in (new uid) or an approval may
        // never have written this user's index, so the mess exists but this
        // account is not linked to it. Relink by the signed-in email.
        if (!finalIds.length && !offline) {
            // currentMess is the account's own note of the mess it last had, and
            // the member row there proves the join, so it is tried first: the
            // index can be missing for an account that is in a mess. A cold
            // start can read before the socket is ready, so retry once before
            // telling the user there is no mess.
            this._showRestoringMess();
            for (let attempt = 0; attempt < 2; attempt++) {
                const recoveredMid = (await this._recoverFromCurrentMess()) || (await this._recoverMembershipByEmail());
                if (recoveredMid) { this.enterMess(recoveredMid); return; }
                if (attempt === 0) await new Promise(r => setTimeout(r, 900));
            }
        }
        if (finalIds.length === 1) {
            const onlyMid = finalIds[0];
            let messOk = true;
            if (!offline) {
                try {
                    const ms = await db.ref(`messes/${onlyMid}/settings`).once('value');
                    messOk = ms.exists();
                } catch (e) { messOk = true; }
            }
            if (messOk) { this.enterMess(onlyMid); return; }
            // Mess data is gone/unreadable: show the list so the user can remove it.
        }
        if (finalIds.length > 0) {
            this.showScreen('mess-select-screen');
            const div = document.getElementById('my-messes-list');
            let html = '<div class="card-body">';
            for (const mid of finalIds) {
                let s = {};
                try { s = JSON.parse(localStorage.getItem(`mess_settings_${mid}`) || '{}'); } catch (e) {}
                if (!offline) {
                    if (Object.keys(s).length) {
                        db.ref(`messes/${mid}/settings`).once('value').then(ms => { try { localStorage.setItem(`mess_settings_${mid}`, JSON.stringify(ms.val() || {})); } catch (e) {} }).catch(() => {});
                    } else {
                        try {
                            const ms = await db.ref(`messes/${mid}/settings`).once('value');
                            s = ms.val() || {};
                            try { localStorage.setItem(`mess_settings_${mid}`, JSON.stringify(s)); } catch (e) {}
                        } catch (e) {}
                    }
                }
                html += `<div class="mess-item" onclick="App.enterMess('${mid}')">
                    <div class="mess-item-icon"><span class="material-icons-round">home</span></div>
                    <div class="mess-item-info"><h4>${this.esc(s.messName || (s.messCode ? 'Unnamed' : 'Mess unavailable'))}</h4><p>${data[mid].role || 'member'} | ${s.messCode || ''}</p></div>
                    <button class="mess-item-leave" title="${this._currentLang === 'bn' ? 'মেস ছাড়ুন' : 'Leave mess'}" onclick="event.stopPropagation();App.leaveFromSelect('${mid}')"><span class="material-icons-round">logout</span></button>
                    <span class="material-icons-round" style="color:var(--text-secondary)">chevron_right</span>
                </div>`;
            }
            div.innerHTML = html + '</div>';
            this._setupMessSelectPullRefresh();
            return;
        }
        this._hideSplash();
        this.showScreen('mess-select-screen');
        document.getElementById('my-messes-list').innerHTML = '<div class="card-body"><p class="empty-state">No mess yet. Create or join one below.</p></div>';
        this._setupMessSelectPullRefresh();
    },

    // Shown while the app looks for the account's mess, so a slow read does not
    // look like "No mess yet".
    _showRestoringMess() {
        try {
            this.showScreen('mess-select-screen');
            const div = document.getElementById('my-messes-list');
            if (div) div.innerHTML = `<div class="card-body"><p class="empty-state">${this._currentLang === 'bn' ? 'মেস ফিরিয়ে আনা হচ্ছে…' : 'Restoring your mess…'}</p></div>`;
        } catch (e) {}
    },

    // A person can end up with an empty mess list even though the mess still
    // lists them: Firebase gives a new uid when the account is re-created, and an
    // admin approval cannot always write another user's index. The member row
    // still carries their email, so relink the signed-in account to that mess
    // instead of showing "No mess yet".
    async _recoverMembershipByEmail() {
        if (!this.currentUser || this._offline()) return null;
        const uid = this.myKey();
        if (!uid) return null;
        let codes = {};
        try { codes = (await db.ref('messCodes').once('value')).val() || {}; } catch (e) { return null; }
        const ids = [...new Set(Object.values(codes))]
            .filter(mid => typeof mid === 'string' && this._validMid(mid))
            .slice(0, 25);
        const matches = [];
        await Promise.all(ids.map(async mid => {
            const self = await this._selfMemberRow(mid);
            if (self && self.row && self.row.status !== 'pending') matches.push({ mid, row: self.row });
        }));
        if (!matches.length) return null;
        matches.sort((a, b) =>
            (b.row.role === 'admin') - (a.row.role === 'admin') ||
            ((b.row.joinedAt || 0) - (a.row.joinedAt || 0))
        );
        const pick = matches[0];
        if (this._lastRecoveredMid === pick.mid) return null;
        this._lastRecoveredMid = pick.mid;
        try {
            await db.ref(`users/${uid}/messes/${pick.mid}`).set({ role: pick.row.role || 'member', joinedAt: pick.row.joinedAt || Date.now() });
            await db.ref(`users/${uid}/currentMess`).set(pick.mid);
        } catch (e) { return null; }
        try { this._userMessesCacheUpdate(pick.mid, pick.row.role || 'member'); } catch (e) {}
        return pick.mid;
    },

    // The list under users/<key>/messes is missing for some accounts even though
    // the mess still lists them (a join made before the index was written, or an
    // approval that could not write another account's record). currentMess is
    // written by this account, so it is always readable here; the member row in
    // that mess is the proof. The index is repaired so the next login is direct.
    async _recoverFromCurrentMess() {
        if (!this.currentUser || this._offline()) return null;
        let mid = null;
        try { mid = (await db.ref(`users/${this.myKey()}/currentMess`).once('value')).val() || null; } catch (e) { return null; }
        if (!mid || !this._validMid(mid) || this._lastRecoveredMid === mid) return null;
        let self = null;
        try { self = await this._selfMemberRow(mid); } catch (e) { return null; }
        if (!self || !self.row || self.row.status === 'pending') return null;
        this._lastRecoveredMid = mid;
        const role = self.row.role || 'member';
        try { await db.ref(`users/${this.myKey()}/messes/${mid}`).set({ role, joinedAt: self.row.joinedAt || Date.now() }); } catch (e) {}
        try { this._userMessesCacheUpdate(mid, role); } catch (e) {}
        return mid;
    },

    _userMessesCacheUpdate(mid, role) {
        if (!this.currentUser || !this._validMid(mid)) return;
        try {
            const key = `user_messes_${this.currentUser.uid}`;
            const c = JSON.parse(localStorage.getItem(key) || '{}');
            if (role) c[mid] = { role: role, joinedAt: Date.now() };
            else delete c[mid];
            localStorage.setItem(key, JSON.stringify(c));
        } catch (e) {}
    },

    // True only if the user currently belongs to a mess that still exists and has
    // a member record for them. Phantom/leftover index entries are purged.
    async _hasValidMembership() {
        if (!this.currentUser) return false;
        const uid = this.myKey();
        let data = {};
        try { data = (await db.ref(`users/${uid}/messes`).once('value')).val() || {}; } catch (e) { return false; }
        const ids = Object.keys(data).filter(k => this._validMid(k));
        if (!ids.length) return false;
        const stale = [];
        for (const mid of ids) {
            try {
                const self = await this._selfMemberRow(mid);
                if (!self) stale.push(mid);
            } catch (e) {
                if (e && e.code === 'PERMISSION_DENIED') stale.push(mid);
            }
        }
        if (stale.length) {
            const patch = {};
            stale.forEach(mid => { patch[`users/${uid}/messes/${mid}`] = null; this._userMessesCacheUpdate(mid, null); });
            if (stale.length === ids.length) patch[`users/${uid}/currentMess`] = null;
            db.ref().update(patch).catch(() => {});
        }
        return stale.length < ids.length;
    },

    leaveFromSelect(mid) {
        if (!this.currentUser || !this._validMid(mid)) return;
        const bn = this._currentLang === 'bn';
        this.showConfirm(
            bn ? 'মেস ছাড়ুন' : 'Leave Mess',
            bn ? 'আপনি কি এই মেস ছাড়তে চান?' : 'Are you sure you want to leave this mess?',
            ok => { if (ok) this._leaveFromSelect(mid); }
        );
    },

    async _leaveFromSelect(mid) {
        if (!this.currentUser) return;
        const uid = this.myKey();
        const selfRow = await this._selfMemberRow(mid);
        const isMember = !!selfRow;
        if (isMember) {
            // Reuse the normal leave flow (manager step-down, last-member delete).
            const role = (selfRow.row && selfRow.row.role) || 'member';
            this.messId = mid;
            this.userRole = role;
            try {
                const cached = JSON.parse(localStorage.getItem(`mess_settings_${mid}`) || 'null');
                this.messCode = cached && cached.messCode ? cached.messCode : null;
                this.messName = cached && cached.messName ? cached.messName : null;
            } catch (e) { this.messCode = null; this.messName = null; }
            await this._doLeaveMess(role === 'admin');
            return;
        }
        // Not a real member — just remove the stale index entry.
        try {
            const patch = {};
            patch[`users/${uid}/messes/${mid}`] = null;
            const cm = await db.ref(`users/${uid}/currentMess`).once('value');
            if (cm.val() === mid) patch[`users/${uid}/currentMess`] = null;
            await db.ref().update(patch);
        } catch (e) { /* best effort */ }
        this._userMessesCacheUpdate(mid, null);
        try {
            localStorage.removeItem(`mess_settings_${mid}`);
            localStorage.removeItem(`mess_role_${mid}`);
        } catch (e) {}
        this.toast(this._currentLang === 'bn' ? 'মেস ছাড়া হয়েছে' : 'Left mess', 'success');
        this.messId = null; this.messCode = null; this.messName = null;
        this.loadMyMesses();
    },

    _setupMessSelectPullRefresh() {
        const screen = document.getElementById('mess-select-screen');
        if (!screen || screen._pullSetup) return;
        screen._pullSetup = true;
        let startY = 0, pulling = false;
        const indicator = document.createElement('div');
        indicator.style.cssText = 'position:fixed;top:0;left:50%;transform:translateX(-50%) translateY(-50px);background:white;color:#333;padding:8px 20px;border-radius:20px;font-size:13px;font-weight:600;z-index:999;box-shadow:0 2px 8px rgba(0,0,0,0.15);transition:transform .2s';
        indicator.textContent = 'Pull to refresh';
        document.body.appendChild(indicator);
        screen.addEventListener('touchstart', e => { if (screen.classList.contains('active')) { startY = e.touches[0].clientY; pulling = true; } }, { passive: true });
        screen.addEventListener('touchmove', e => {
            if (!pulling) return;
            const dy = e.touches[0].clientY - startY;
            if (dy > 10 && screen.scrollTop <= 0) {
                indicator.style.transform = `translateX(-50%) translateY(${Math.min(dy * 0.5 - 20, 30)}px)`;
                indicator.textContent = dy > 80 ? 'Release to refresh' : 'Pull to refresh';
            }
        }, { passive: true });
        screen.addEventListener('touchend', e => {
            if (!pulling) return;
            pulling = false;
            const dy = (e.changedTouches?.[0]?.clientY || 0) - startY;
            indicator.style.transform = 'translateX(-50%) translateY(-50px)';
            if (dy > 80 && screen.scrollTop <= 0) {
                indicator.textContent = 'Refreshing...';
                indicator.style.transform = 'translateX(-50%) translateY(30px)';
                this.loadMyMesses().then(() => {
                    setTimeout(() => { indicator.style.transform = 'translateX(-50%) translateY(-50px)'; }, 1000);
                });
            }
        }, { passive: true });
    },

    _setupAppPullRefresh() {
        if (this._pullAppSetup) return;
        this._pullAppSetup = true;
        let startY = 0, pulling = false, target = null, armed = false;
        const indicator = document.createElement('div');
        indicator.className = 'pull-refresh-indicator';
        indicator.innerHTML = '<span class="material-icons-round pull-refresh-icon">refresh</span><span class="pull-refresh-text">Pull to refresh</span>';
        document.body.appendChild(indicator);
        const icon = indicator.querySelector('.pull-refresh-icon');
        const label = indicator.querySelector('.pull-refresh-text');
        const show = y => { indicator.style.transform = 'translateX(-50%) translateY(' + y + 'px)'; };
        const hide = () => { indicator.classList.remove('active'); icon.style.transform = ''; show(-70); };
        const appActive = () => { const a = document.getElementById('app-screen'); return !!(a && a.classList.contains('active')); };
        const blocked = () => {
            const mo = document.getElementById('modal-overlay');
            const dl = document.getElementById('dlg');
            return (mo && mo.classList.contains('active')) || (dl && !dl.hidden);
        };
        const atTop = el => {
            if ((window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0) > 0) return false;
            let n = el;
            while (n && n !== document.body) { if (n.scrollTop > 0) return false; n = n.parentElement; }
            return true;
        };
        const formPages = ['addcost', 'addmeal', 'adddeposit'];
        document.addEventListener('touchstart', e => {
            if (!appActive() || blocked() || formPages.includes(this.currentPage)) { pulling = false; return; }
            startY = e.touches[0].clientY;
            target = e.touches[0].target;
            pulling = true; armed = false;
        }, { passive: true });
        document.addEventListener('touchmove', e => {
            if (!pulling) return;
            const dy = e.touches[0].clientY - startY;
            if (dy > 8 && atTop(target)) {
                armed = true;
                indicator.classList.add('active');
                show(Math.min(dy * 0.45, 44) - 62);
                label.textContent = dy > 90 ? 'Release to refresh' : 'Pull to refresh';
                icon.style.transform = 'rotate(' + (dy * 3) + 'deg)';
            } else if (dy <= 0) {
                armed = false; hide();
            }
        }, { passive: true });
        document.addEventListener('touchend', e => {
            if (!pulling) return;
            const dy = ((e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : 0) - startY;
            const fire = armed && dy > 90;
            pulling = false; armed = false;
            if (fire) {
                label.textContent = 'Refreshing...';
                icon.style.transform = '';
                icon.style.animation = 'spin 1s linear infinite';
                show(14);
                // Pull-to-refresh also re-reads the Google profile photo.
                try { this.refreshUserProfile(true); } catch (err) {}
                try { this._refreshCurrentPage(); } catch (err) {}
                setTimeout(() => { icon.style.animation = ''; hide(); }, 900);
            } else { hide(); }
        }, { passive: true });
    },

    _ensureMessCodeIndex(mid, code) {
        if (!mid || !code || this._offline()) return;
        try {
            db.ref(`messCodes/${code}`).once('value').then(sn => {
                if (!sn.exists()) return db.ref(`messCodes/${code}`).set(mid);
            }).catch(() => {});
        } catch (e) { /* best-effort */ }
    },

    async enterMess(mid, opts) {
        if (!this._validMid(mid)) {
            try { localStorage.removeItem('current_mess_id'); } catch (e) {}
            this.messId = null;
            this._stopMessLive();
            this.toast('Invalid mess. Please create or join a mess.', 'error');
            return this.loadMyMesses();
        }
        this.messId = mid;
        this._restoreSelMonth();
        // A different mess starts from placeholders again, so the dashboard
        // shows its loading state while the first fetch runs. Re-entering the
        // mess that is already open (boot restore -> auth) must keep the values
        // it has painted, otherwise the loading state covers good data.
        if (this._dashMess !== mid) this._dashLoaded = false;
        this._dashMess = mid;
        this._warmHotCache();
        this.messCode = null;
        // Remember where this account was in, so the next sign-in goes straight
        // back into the mess rather than the create/join page.
        try { localStorage.setItem('mess_last_' + this.myKey(), mid); } catch (e) {}
        try { localStorage.setItem('mess_boot_mess', mid); } catch (e) {}
        const settingsCacheKey = `mess_settings_${mid}`;
        const roleCacheKey = `mess_role_${mid}`;
        const offline = this._offline();
        let roleFromRow = null;
        try {
            if (!offline) {
                if (!opts || !opts.skipMemberCheck) {
                    if (opts && opts.restored) {
                        // Automatic restore of the last mess: open it at once from
                        // the cached settings and check the membership behind the
                        // scenes. The check still drops a stale hint back to the
                        // mess list, but it no longer delays the first screen by a
                        // network round trip.
                        this._verifyRestoredMember(mid, this._selfMemberRow(mid));
                        this._bootMark('member');
                    } else {
                    const self = await this._selfMemberRow(mid);
                    if (!self) {
                        try { localStorage.removeItem('mess_last_' + this.myKey()); } catch (e3) {}
                        try { localStorage.removeItem('mess_boot_mess'); } catch (e3) {}
                        try { await db.ref(`users/${this.myKey()}/messes/${mid}`).remove(); } catch (e2) {}
                        try { await db.ref(`users/${this.myKey()}/currentMess`).remove(); } catch (e2) {}
                        this._userMessesCacheUpdate(mid, null);
                        this.toast('You are no longer a member of this mess', 'error');
                        this.messId = null;
                        this._stopMessLive();
                        return this.loadMyMesses();
                    }
                    this._bootMark('member');
                    roleFromRow = self.row.role || 'member';
                    if (roleFromRow === 'admin') {
                        try { await this._migrateMessToEmailKeys(mid); } catch (e2) {}
                    }
                    }
                }
                // Remember the single active mess for this user.
                db.ref(`users/${this.myKey()}/currentMess`).set(mid).catch(() => {});
                let cachedSettings = null;
                try { cachedSettings = JSON.parse(localStorage.getItem(settingsCacheKey) || 'null'); } catch (e2) {}
                if (cachedSettings) {
                    // Cache-first: show the app immediately, refresh in background.
                    this.messCode = cachedSettings.messCode || null;
                    this.messName = cachedSettings.messName || null;
                    this.userRole = localStorage.getItem(roleCacheKey) || 'member';
                    db.ref(`messes/${mid}/settings`).once('value').then(sn => {
                        if (this.messId !== mid) return;
                        const v = sn.val() || {};
                        this.messCode = v.messCode;
                        this.messName = v.messName;
                        try { localStorage.setItem(settingsCacheKey, JSON.stringify(v)); } catch (e2) {}
                        this._ensureMessCodeIndex(mid, v.messCode);
                    }).catch(() => {});
                    db.ref(`messes/${mid}/members/${this.myKey()}/role`).once('value').then(rn => {
                        if (this.messId !== mid) return;
                        this.userRole = rn.val() || 'member';
                        try { localStorage.setItem(roleCacheKey, this.userRole); } catch (e2) {}
                    }).catch(() => {});
                } else {
                    // First enter for this mess — the data is needed, wait for it.
                    const s = await db.ref(`messes/${mid}/settings`).once('value');
                    const v = s.val() || {};
                    this.messCode = v.messCode;
                    this.messName = v.messName;
                    try { localStorage.setItem(settingsCacheKey, JSON.stringify(v)); } catch (e) {}
                    this._ensureMessCodeIndex(mid, v.messCode);
                    try {
                        const roleSnap = await db.ref(`messes/${mid}/members/${this.myKey()}/role`).once('value');
                        this.userRole = roleSnap.val() || 'member';
                        try { localStorage.setItem(roleCacheKey, this.userRole); } catch (e) {}
                    } catch (e) {
                        try { this.userRole = localStorage.getItem(roleCacheKey) || 'member'; } catch (e2) {}
                    }
                }
            } else {
                try {
                    const cached = JSON.parse(localStorage.getItem(settingsCacheKey) || '{}');
                    this.messCode = cached.messCode || null;
                    this.messName = cached.messName || 'My Mess';
                    this.userRole = localStorage.getItem(roleCacheKey) || 'member';
                } catch (e2) {}
            }
        } catch (e) {
            try {
                const cached = JSON.parse(localStorage.getItem(settingsCacheKey) || '{}');
                this.messCode = cached.messCode || null;
                this.messName = cached.messName || 'My Mess';
                this.userRole = localStorage.getItem(roleCacheKey) || 'member';
            } catch (e2) {}
        }
        // The member row is the source of truth, not the cached role.
        if (roleFromRow) this.userRole = roleFromRow;
        try { this.setupPresence(); } catch (e) {}
        try { await this.loadMyPerms(); } catch (e) {}
        this.showApp();
        this._watchMessLive();
        // A cold start can briefly look offline to the bridge, before the VoIP
        // socket and the network check settle. Warm the cache now when online
        // and try again a moment later, so the next offline launch already has
        // meals, money, expenses and notices cached without visiting a page.
        this._proactiveCache(mid);
        setTimeout(() => { try { this._proactiveCache(mid); } catch (e) {} }, 2500);
    },

    async _proactiveCache(mid) {
        if (this._offline()) return;
        try {
            const [members, bazarItems, deposits, meals, perms, notices, mealHistory, bazarDuty] = await Promise.all([
                db.ref(`messes/${mid}/members`).once('value'),
                db.ref(`messes/${mid}/bazarItems`).once('value'),
                db.ref(`messes/${mid}/deposits`).once('value'),
                db.ref(`messes/${mid}/meals`).once('value'),
                db.ref(`messes/${mid}/permissions`).once('value'),
                db.ref(`messes/${mid}/notices`).once('value'),
                db.ref(`messes/${mid}/mealHistory`).once('value'),
                db.ref(`messes/${mid}/bazarDuty`).once('value')
            ]);
            this._cacheSet('members', members.val() || {});
            this._cacheSet('bazarItems', bazarItems.val() || {});
            this._cacheSet('deposits', deposits.val() || {});
            this._cacheSet('meals_month', meals.val() || {});
            this._cacheSet('permissions', perms.val() || {});
            this._cacheSet('notices', notices.val() || {});
            this._cacheSet('mealHistory', mealHistory.val() || {});
            this._cacheSet('bazarDuty', bazarDuty.val() || {});
            try {
                const settingsSnap = await db.ref(`messes/${mid}/settings`).once('value');
                this._cacheSet('settings', settingsSnap.val() || {});
                try { localStorage.setItem(`mess_settings_${mid}`, JSON.stringify(settingsSnap.val() || {})); } catch (e) {}
            } catch (e) {}
            try {
                const todayKey = this.dk(new Date());
                const todaySnap = await db.ref(`messes/${mid}/meals/${todayKey}`).once('value');
                this._cacheSet('meals_today_' + todayKey, todaySnap.val() || {});
            } catch (e) {}
            try {
                const picSnap = await db.ref(`users/${this.myKey()}/profilePicture`).once('value');
                const pic = picSnap.val();
                if (pic) this._cacheSetGlobal('profilePic', pic);
            } catch (e) {}
        } catch (e) {}
    },

    setupPresence() {
        if (!this.messId || !this.currentUser) return;
        const uid = this.myKey();
        const presRef = db.ref(`messes/${this.messId}/online/${uid}`);
        presRef.set(true);
        presRef.onDisconnect().remove();
    },

    async leaveMess() {
        const lang = this._currentLang || 'en';
        const iAmAdmin = this.userRole === 'admin';
        const body = document.getElementById('modal-body');
        if (iAmAdmin) {
            const msg = lang === 'bn' ? 'আপনি এই মেসের ম্যানেজার। মেস ছাড়তে হলে আগে ম্যানেজার পদ ছেড়ে দিতে হবে। কনফার্ম করলে আপনি ম্যানেজার পদ ছেড়ে মেস ছেড়ে যাবেন।' : "You are this mess's manager. You must step down as manager before leaving. Confirm to step down as manager and leave the mess.";
            body.innerHTML = `<p style="margin:0;font-size:15px">${msg}</p><div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">${lang === 'bn' ? 'বাতিল' : 'Cancel'}</button><button class="btn-danger" onclick="App.closeModal();App._doLeaveMess(true)">${lang === 'bn' ? 'কনফার্ম' : 'Confirm'}</button></div>`;
            document.getElementById('modal-title').textContent = lang === 'bn' ? 'ম্যানেজার পদ ছেড়ে মেস ছাড়ুন' : 'Step Down as Manager & Leave';
        } else {
            const msg = lang === 'bn' ? 'আপনি কি সত্যিই এই মেস ছাড়তে চান?' : 'Are you sure you want to leave this mess?';
            body.innerHTML = `<p style="margin:0;font-size:15px">${msg}</p><div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">${lang === 'bn' ? 'বাতিল' : 'Cancel'}</button><button class="btn-danger" onclick="App.closeModal();App._doLeaveMess()">${lang === 'bn' ? 'ছাড়ুন' : 'Leave'}</button></div>`;
            document.getElementById('modal-title').textContent = lang === 'bn' ? 'মেস ছাড়ুন' : 'Leave Mess';
        }
        this.openModal();
        document.getElementById('modal').classList.add('confirm-mode');
    },
    async _doLeaveMess(stepDown) {
        if (!this.messId || !this.currentUser) return;
        try {
            const uid = this.myKey();
            const mid = this.messId;
            const mSnap = await db.ref(`messes/${mid}/members`).once('value');
            const others = Object.keys(mSnap.val() || {}).filter(id => id !== uid && !id.startsWith('member_'));
            if (!others.length) {
                if (this.userRole !== 'admin') {
                    try { await db.ref(`messes/${mid}/members/${uid}/role`).set('admin'); } catch (e) { /* sole member may self-promote */ }
                }
                const ok = await this.deleteMessFully(mid);
                if (ok) {
                    this._userMessesCacheUpdate(mid, null);
                    this.toast(this._currentLang === 'bn' ? 'শেষ ব্যক্তি চলে গেছে — মেস মুছে ফেলা হয়েছে' : 'Last person left — mess deleted', 'success');
                    this.messId = null; this.messCode = null; this.messName = null;
                    this.loadMyMesses();
                    return;
                }
            }
            if (stepDown) {
                const stepDownUpdates = {};
                stepDownUpdates[`messes/${mid}/members/${uid}/role`] = 'member';
                stepDownUpdates[`messes/${mid}/permissions/${uid}`] = null;
                await db.ref().update(stepDownUpdates);
                this.userRole = 'member';
                try { localStorage.setItem(`mess_role_${mid}`, 'member'); } catch (e) {}
            }
            const updates = {};
            updates[`messes/${mid}/members/${uid}`] = null;
            updates[`messes/${mid}/permissions/${uid}`] = null;
            updates[`users/${uid}/messes/${mid}`] = null;
            updates[`users/${uid}/currentMess`] = null;
            // Also clear the legacy uid-keyed records if this account migrated.
            if (this.currentUser && this.currentUser.uid !== uid) {
                updates[`messes/${mid}/members/${this.currentUser.uid}`] = null;
                updates[`messes/${mid}/permissions/${this.currentUser.uid}`] = null;
                updates[`users/${this.currentUser.uid}/messes/${mid}`] = null;
                updates[`users/${this.currentUser.uid}/currentMess`] = null;
            }
            await db.ref().update(updates);
            this._userMessesCacheUpdate(mid, null);
            if (stepDown) {
                this.toast(this._currentLang === 'bn' ? 'ম্যানেজার পদ ছেড়ে মেস ছেড়ে হয়েছে' : 'Stepped down as manager and left the mess', 'success');
            } else {
                this.toast(this._currentLang === 'bn' ? 'মেস ছাড়া হয়েছে' : 'Left mess', 'success');
            }
            this.messId = null; this.messCode = null; this.messName = null;
            this.loadMyMesses();
        } catch (e) { this.toast(this._currentLang === 'bn' ? 'মেস ছাড়তে সমস্যা' : 'Error leaving mess', 'error'); }
    },

    async createMess() {
        const name = document.getElementById('create-mess-name').value.trim();
        if (!name) { this.toast('Enter mess name', 'error'); return; }

        // Prevent joining/creating a second mess (phantom entries are ignored/cleaned)
        if (await this._hasValidMembership()) {
            this.toast('You can only belong to one mess at a time. Leave your current mess first.', 'error');
            return;
        }

        const btn = document.getElementById('create-mess-btn');
        btn.textContent = 'Creating...'; btn.disabled = true;
        try {
            const code = this.genCode(6);
            const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Connection timeout')), 15000));
            const newKey = db.ref('messes').push().key;
            if (!newKey || typeof newKey !== 'string' || newKey === 'undefined' || newKey === 'null') {
                this.toast('Error: could not generate mess id. Please try again.', 'error');
                btn.textContent = 'Create Mess'; btn.disabled = false;
                return;
            }
            const write = db.ref(`messes/${newKey}`).set({
                settings: { messName: name, messCode: code, owner: this.currentUser.uid, createdAt: Date.now() },
                members: { [this.myKey()]: { name: this.currentUser.displayName || 'Admin', email: this.currentUser.email, role: 'admin', joinedAt: Date.now() } }
            });
            await Promise.race([write, timeout]);
            await Promise.race([db.ref(`users/${this.myKey()}/currentMess`).set(newKey), timeout]);
            await Promise.race([db.ref(`users/${this.myKey()}/messes/${newKey}`).set({ role: 'admin', joinedAt: Date.now() }), timeout]);
            db.ref(`messCodes/${code}`).set(newKey).catch(() => {});
            this._userMessesCacheUpdate(newKey, 'admin');
            this.toast('Mess created!', 'success');
            document.getElementById('create-mess-name').value = '';
            this.enterMess(newKey, { skipMemberCheck: true });
        } catch (e) { this.toast(this.errText(e), 'error'); }
        finally { btn.textContent = 'Create Mess'; btn.disabled = false; }
    },

    async joinMess() {
        const code = document.getElementById('join-mess-code').value.trim().toUpperCase();
        if (!code || code.length !== 6) { this.toast('Enter 6-digit code', 'error'); return; }

        // Prevent joining/creating a second mess (phantom entries are ignored/cleaned)
        if (await this._hasValidMembership()) {
            this.toast('You can only belong to one mess at a time. Leave your current mess first.', 'error');
            return;
        }

        const btn = document.getElementById('join-mess-btn');
        btn.textContent = 'Joining...'; btn.disabled = true;
        try {
            let mid = null;
            try {
                const idxSnap = await db.ref(`messCodes/${code}`).once('value');
                if (idxSnap.exists()) mid = idxSnap.val();
            } catch (e) { /* fall back to legacy query below */ }
            if (!mid) {
                try {
                    const snap = await db.ref('messes').orderByChild('settings/messCode').equalTo(code).once('value');
                    if (snap.exists()) snap.forEach(s => { if (!mid) mid = s.key; });
                } catch (e) { /* index missing and legacy query denied */ }
            }
            if (!mid || !this._validMid(String(mid))) { this.toast('Mess not found', 'error'); btn.textContent = 'Join Mess'; btn.disabled = false; return; }
            mid = String(mid);
            const existingSnap = await db.ref(`messes/${mid}/members/${this.myKey()}`).once('value');
            if (existingSnap.exists()) {
                const ed = existingSnap.val() || {};
                if (ed.status === 'pending') {
                    // Direct join: activate any old pending request immediately.
                    try { await db.ref(`messes/${mid}/members/${this.myKey()}/status`).set('active'); } catch (e2) {}
                }
                await db.ref(`users/${this.myKey()}/currentMess`).set(mid);
                await db.ref(`users/${this.myKey()}/messes/${mid}`).set({ role: ed.role || 'member', joinedAt: ed.joinedAt || Date.now() });
                this._userMessesCacheUpdate(mid, ed.role || 'member');
                this.toast('Joined!', 'success');
                document.getElementById('join-mess-code').value = '';
                this.enterMess(mid);
                btn.textContent = 'Join Mess'; btn.disabled = false;
                return;
            }
            const joinUid = this.myKey();
            let indexed = false;
            try {
                // Own index first: the rules only accept a member row for a uid whose
                // users/<uid>/currentMess (or users/<uid>/messes) already names this
                // mess, so the old order could be rejected with PERMISSION_DENIED.
                await db.ref(`users/${joinUid}/currentMess`).set(mid);
                await db.ref(`users/${joinUid}/messes/${mid}`).set({ role: 'member', joinedAt: Date.now() });
                indexed = true;
                await db.ref(`messes/${mid}/members/${joinUid}`).set({ name: this.currentUser.displayName || 'Member', email: this.currentUser.email, role: 'member', status: 'active', joinedAt: Date.now() });
            } catch (err) {
                if (indexed) {
                    try { await db.ref(`users/${joinUid}/messes/${mid}`).remove(); } catch (e2) {}
                    try { await db.ref(`users/${joinUid}/currentMess`).remove(); } catch (e2) {}
                }
                this.toast(this.errText(err), 'error');
                return;
            }
            this._userMessesCacheUpdate(mid, 'member');
            this.toast('Joined successfully!', 'success');
            document.getElementById('join-mess-code').value = '';
            this.enterMess(mid);
        } catch (e) { this.toast(this.errText(e), 'error'); }
        finally { btn.textContent = 'Join Mess'; btn.disabled = false; }
    },

    genCode(n) { const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let r = ''; for (let i = 0; i < n; i++) r += c[Math.floor(Math.random() * c.length)]; return r; },

    // True when this page load is a reload of an already open app (the refresh
    // button, pull-to-refresh, the WebView reloading the page) rather than a
    // fresh launch. sessionStorage survives a reload but not a relaunch, so it
    // backs up the navigation entry when that entry is not available.
    _isPageReload() {
        if (this._pageReload !== undefined) return this._pageReload;
        let reloaded = false;
        try {
            const nav = ((performance.getEntriesByType && performance.getEntriesByType('navigation')) || [])[0];
            if (nav) reloaded = nav.type === 'reload';
            else reloaded = sessionStorage.getItem('mess_page_alive') === '1';
            sessionStorage.setItem('mess_page_alive', '1');
        } catch (e) { /* ignore */ }
        this._pageReload = reloaded;
        return reloaded;
    },

    showApp() {
        this._bootMark('showApp');
        this.showScreen('app-screen');
        this._hideSplash();
        try { history.pushState({ page: 'dashboard' }, ''); } catch (e) { /* ignore */ }
        // A relaunch always lands on the dashboard; only a page reload (the
        // refresh button, pull-to-refresh or the WebView reloading the page)
        // keeps the page that was open. sessionStorage survives a reload but
        // not a relaunch, so it is exactly the signal needed here.
        if (!this._shownOnce) {
            this._shownOnce = true;
            this._shownForMess = this.messId;
            const savedPage = this._isPageReload() ? localStorage.getItem('mess_currentPage') : null;
            const validPages = ['dashboard','members','bazaar','meals','balance','profile'];
            this.navigate(validPages.includes(savedPage) ? savedPage : 'dashboard');
        }
        else if (this._shownForMess !== this.messId) {
            // Entering another mess (or signing in again) starts on the dashboard;
            // a second boot call for the same mess keeps the page already chosen.
            this._shownForMess = this.messId;
            this.navigate('dashboard');
        }

        // Refresh the live meter balance/history on every app open (and when
        // the app comes back to the foreground).
        try { this._refreshElectricity(true); } catch (e) {}

        // Boot update check (once per launch, after the UI is up) — shows the
        // forced, non-skippable update dialog when a newer build is on Drive.
        if (!this._bootUpdateChecked) {
            this._bootUpdateChecked = true;
            setTimeout(() => this.checkAppUpdate(), 3500);
        }
    },

    navigate(page) {
        if (!this._fromPopstate && this.currentPage && this.currentPage !== page) {
            if (!this._pageHistory) this._pageHistory = [];
            if (this._pageHistory.length < 30) this._pageHistory.push(this.currentPage);
        }
        this.currentPage = page;
        try { this.nameSuggestHide(); } catch (e) {}
        if (page !== 'electricity') this._elecDetailsOpen = false;
        try { localStorage.setItem('mess_currentPage', page); } catch (e) {}
        document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
        const pg = document.getElementById('page-' + page);
        if (pg) pg.classList.add('active');
        document.querySelectorAll('.bottom-nav-item').forEach(n => n.classList.remove('active'));
        const bni = document.querySelector(`.bottom-nav-item[data-page="${page}"]`);
        if (bni) bni.classList.add('active');
        document.getElementById('app-screen').classList.toggle('on-dashboard', page === 'dashboard');
        document.getElementById('app-screen').classList.toggle('on-notices', page === 'notices');
        document.getElementById('app-screen').classList.toggle('on-duty', page === 'duty');
        document.getElementById('app-screen').classList.toggle('on-members', page === 'members');
        document.getElementById('app-screen').classList.toggle('on-bazarnote', page === 'bazarnote');
        document.getElementById('app-screen').classList.toggle('on-monthly', page === 'monthly');
        document.getElementById('app-screen').classList.toggle('on-electricity', page === 'electricity');
        const titles = { dashboard: this.t('nav_dashboard'), members: this.t('mm_title'), meals: this.t('me_title'), bazaar: this.t('el_title'), balance: this.t('mm2_title'), notices: this.t('nb_title'), monthly: this.t('an_title'), profile: this.t('prof_title'), duty: this.t('dt_title'), bazarnote: this.t('bn_title'), mealhistory: this.t('mr_title'), costhistory: 'Expense History', dephistory: 'Deposit History', noticehistory: 'Notice History', costtrash: this.t('de_title'), deptrash: this.t('dt2_title') };
        const hideTopbar = [];
        document.getElementById('page-title').textContent = titles[page] || page.charAt(0).toUpperCase() + page.slice(1);
        document.querySelector('.topbar').style.display = '';
        const topbarActions = document.getElementById('topbar-actions');
        topbarActions.innerHTML = '';
        if (page === 'bazaar') topbarActions.innerHTML = '<button class="topbar-btn" onclick="App.navigate(\'costtrash\')"><span class="material-icons-round">delete</span></button>';
        if (page === 'balance') topbarActions.innerHTML = '<button class="topbar-btn" onclick="App.navigate(\'deptrash\')"><span class="material-icons-round">delete</span></button>';
        if (page !== 'dashboard' && !this._fromPopstate) { try { history.pushState({ page }, ''); } catch (e) { /* ignore */ } }
        this._fromPopstate = false;
        try {
            window.scrollTo(0, 0);
            document.querySelectorAll('.page').forEach(p => { p.scrollTop = 0; });
            const scroller = document.getElementById('app-screen');
            if (scroller) scroller.scrollTop = 0;
            const main = document.querySelector('.main-content');
            if (main) main.scrollTop = 0;
        } catch (e) { /* ignore */ }
        document.getElementById('app-screen').classList.toggle('on-bazaar', page === 'bazaar');
        document.getElementById('app-screen').classList.toggle('on-balance', page === 'balance');
        document.getElementById('app-screen').classList.toggle('on-profile', page === 'profile');
        document.getElementById('app-screen').classList.toggle('on-addmeal', page === 'addmeal');
        document.getElementById('app-screen').classList.toggle('on-addcost', page === 'addcost');
        document.getElementById('app-screen').classList.toggle('on-adddeposit', page === 'adddeposit');
        document.getElementById('app-screen').classList.toggle('on-mealhistory', page === 'mealhistory');
        document.getElementById('app-screen').classList.toggle('on-costhistory', page === 'costhistory');
        document.getElementById('app-screen').classList.toggle('on-dephistory', page === 'dephistory');
        document.getElementById('app-screen').classList.toggle('on-noticehistory', page === 'noticehistory');
        document.getElementById('app-screen').classList.toggle('on-costtrash', page === 'costtrash');
        document.getElementById('app-screen').classList.toggle('on-deptrash', page === 'deptrash');
        document.getElementById('app-screen').classList.toggle('on-meals', page === 'meals');
        if (page === 'profile') this.updateVersionLabel();
        if (page === 'dashboard') this.loadDashboard();
        if (page === 'notices') this.loadNotices();
        if (page === 'duty') this.loadDuty();
        if (page === 'members') { this.loadFlat(); this._setupFlatTabSwipe(); }
        if (page === 'meals') this.loadMeals();
        if (page === 'addmeal') { this.aamTab = 'meal'; this.loadAddMeal(); }
        if (page === 'addcost') this.loadAddCost();
        if (page === 'adddeposit') this.loadAddDeposit();
        if (page === 'bazaar') this.loadBazarList();
        if (page === 'balance') this.loadManagerMoney();
        if (page === 'profile') this.loadProfile();
        if (page === 'bazarnote') this.loadBazarNote();
        if (page === 'monthly') this.loadMonthly();
        if (page === 'mealhistory') { this._mealHistFilter = 'deleted'; this.loadMealHistory(); }
        if (page === 'costhistory') { this._costHistFilter = 'deleted'; this.loadCostHistory(); }
        if (page === 'dephistory') { this._depHistFilter = 'deleted'; this.loadDepHistory(); }
        if (page === 'noticehistory') { this._noticeHistFilter = 'deleted'; this.loadNoticeHistory(); }
        if (page === 'costtrash') this.loadCostTrash();
        if (page === 'deptrash') this.loadDepTrash();
        this.applyLanguage();
        this._measureBottomBar();
    },

    async loadNotices() {
        if (!this.messId) return;
        const div = document.getElementById('notices-list');
        try {
            const noticeData = this._applyPending(`messes/${this.messId}/notices`, await this._dbGet(`messes/${this.messId}/notices`, 'notices'));
            const noticeArr = Object.entries(noticeData).map(([key, v]) => Object.assign({ key }, v || {}))
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50);
            if (!noticeArr.length) {
                div.innerHTML = `<div class="anotice-empty">
                    <span class="material-icons-round">push_pin</span>
                    <h3>The board is empty</h3>
                    <p>Pin a notice and everyone in the house gets a notification.</p>
                </div>`;
                return;
            }
            div.innerHTML = noticeArr.map(n => {
                const when = n.createdAt ? new Date(n.createdAt).toLocaleString('en-US', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : '';
                return `<div class="anotice-card">
                    <p>${this.esc(n.body || '')}</p>
                    <div class="anotice-meta">
                        <span class="anotice-byline">${this.esc(n.author || '')}${when ? ' · ' + when : ''}</span>
                        <span class="anotice-actions">
                            <button class="icon-btn anotice-edit" onclick="App.editNotice('${n.key}')" aria-label="Edit"><span class="material-icons-round">edit</span></button>
                            <button class="icon-btn anotice-del" onclick="App.deleteNotice('${n.key}')" aria-label="Delete"><span class="material-icons-round">delete</span></button>
                        </span>
                    </div>
                </div>`;
            }).join('');
        } catch (e) { console.error('loadNotices error:', e); }
    },

    async openNoticeHistory() {
        this.navigate('noticehistory');
        return;
        document.getElementById('modal-title').textContent = 'Notice history';
        let rows = '';
        try {
            const noticeData = this._applyPending(`messes/${this.messId}/notices`, await this._dbGet(`messes/${this.messId}/notices`, 'notices'));
            const arr = Object.entries(noticeData || {}).map(([key, v]) => Object.assign({ key }, v || {}))
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            rows = arr.length ? arr.map(n => {
                const when = n.createdAt ? new Date(n.createdAt).toLocaleString('en-US', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : '';
                return `<div class="anotice-hist-row">
                    <p>${this.esc(n.body || '')}</p>
                    <small>${this.esc(n.author || '')}${when ? ' · ' + when : ''}</small>
                </div>`;
            }).join('') : '<p class="anotice-hist-empty">No notices yet</p>';
        } catch (e) { rows = '<p class="anotice-hist-empty">Could not load history</p>'; }
        document.getElementById('modal-body').innerHTML = `<div class="anotice-hist-list">${rows}</div>`;
        document.getElementById('modal-footer').innerHTML = `<div class="modal-confirm-actions"><button class="btn-primary-action" onclick="App.closeModal()">Close</button></div>`;
        this.openModal();
        document.getElementById('modal').classList.add('notice-mode');
    },

    showNoticeModal(editKey, currentBody) {
        this._editingNoticeKey = editKey || null;
        const editing = !!editKey;
        this._noticeOrigBody = editing ? (currentBody || '') : '';
        if (!editing) this._noticeOrigAuthor = '';
        document.getElementById('modal-title').textContent = editing ? 'Edit notice' : 'Pin a notice';
        document.getElementById('modal-body').innerHTML = `
            <p class="anotice-modal-sub">Visible to the whole house</p>
            <div class="form-group">
            <textarea id="notice-body" rows="3" placeholder="Write your notice here..."></textarea></div>`;
        document.getElementById('notice-body').value = currentBody || '';
        document.getElementById('modal-footer').innerHTML = `<div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">Cancel</button><button class="btn-primary-action" onclick="App.saveNotice()">${editing ? 'Save' : 'Pin'}</button></div>`;
        this.openModal();
        document.getElementById('modal').classList.add('notice-mode');
    },

    async editNotice(key) {
        let body = '';
        this._noticeOrigAuthor = '';
        try {
            const noticeData = this._applyPending(`messes/${this.messId}/notices`, await this._dbGet(`messes/${this.messId}/notices`, 'notices'));
            if (noticeData && noticeData[key]) { body = noticeData[key].body || ''; this._noticeOrigAuthor = noticeData[key].author || ''; }
        } catch (e) {}
        this.showNoticeModal(key, body);
    },

    async saveNotice() {
        this._hintOffline();
        const body = document.getElementById('notice-body').value.trim();
        if (!body) { this.toast('Write something first', 'error'); return; }
        const offline = this._offline();
        const editKey = this._editingNoticeKey;
        this._editingNoticeKey = null;
        if (editKey) {
            const oldBody = this._noticeOrigBody || '';
            const author = this._noticeOrigAuthor || this.currentUser?.displayName || 'Manager';
            const userName = this.currentUser?.displayName || 'Manager';
            // An offline-only row is changed in the queue; a server row is updated.
            if (!this._editPendingWrite(editKey, { body })) {
                this._saveWrite(`messes/${this.messId}/notices/${editKey}`, { body, editedAt: Date.now() }, 'update');
            }
            if (body !== oldBody) {
                this._saveWrite(`messes/${this.messId}/noticeHistory`, {
                    action: 'edited', noticeKey: editKey, body, previousBody: oldBody,
                    author, user: userName, createdAt: Date.now()
                }, 'push');
            }
            this._noticeOrigBody = '';
            this._noticeOrigAuthor = '';
        } else {
            this._saveWrite(`messes/${this.messId}/notices`, {
                body,
                author: this.currentUser?.displayName || 'Manager',
                createdAt: Date.now()
            }, 'push');
        }
        this.closeModal();
        this._cacheClearAll();
        this.loadNotices();
        if (offline) this.toast('Saved offline. Syncs when online', 'info');
        else this.toast(editKey ? 'Notice updated' : 'Notice pinned!', 'success');
    },

    async deleteNotice(key) {
        if (!confirm('Remove this notice?')) return;
        const userName = this.currentUser?.displayName || 'Manager';
        let n = null;
        try {
            const noticeData = this._applyPending(`messes/${this.messId}/notices`, await this._dbGet(`messes/${this.messId}/notices`, 'notices'));
            if (noticeData && noticeData[key]) n = noticeData[key];
        } catch (e) {}
        const logDel = async () => {
            if (!n) return;
            await this._saveWrite(`messes/${this.messId}/noticeHistory`, {
                action: 'removed', noticeKey: key, body: n.body || '', author: n.author || '',
                user: userName, createdAt: Date.now()
            }, 'push');
        };
        if (this._dropPendingWrite(key)) {
            await logDel();
            this._cacheClearAll(); this.loadNotices(); this.toast('Notice removed', 'success');
            return;
        }
        try {
            await this._saveWrite(`messes/${this.messId}/notices/${key}`, null, 'remove');
            await logDel();
            this._cacheClearAll(); this.loadNotices(); this.toast('Notice removed', 'success');
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    shortMon(d) { return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]; },

    async loadDuty() {
        if (!this.messId) return;
        try {
            const now = new Date();
            const month = this.mk(now);
            const shortMon = this.shortMon(now);
            const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
            const members = await this._dbGet(`messes/${this.messId}/members`, 'members');
            const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare(members[b]?.name || ''));
            const dutyAll = await this._dbGet(`messes/${this.messId}/bazarDuty`, 'bazarDuty');
            const duty = {};
            Object.entries(dutyAll).forEach(([dk, mid]) => { if (dk.startsWith(month)) duty[dk] = mid; });

            const todayKey = this.dk(now);
            const tMid = duty[todayKey];
            const tName = (tMid && members[tMid] && members[tMid].name) || null;
            document.getElementById('duty-banner').innerHTML =
                `<span class="material-icons-round">event</span><p><strong>Expense today (${now.getDate()} ${shortMon}):</strong> ` +
                (tName ? this.esc(tName) : '<span class="unassigned">Nobody assigned</span>') + `</p>`;

            const assignedDays = new Set(Object.keys(duty).map(dk => parseInt(dk.slice(8, 10), 10)));
            let chips = '';
            for (let d = 1; d <= daysInMonth; d++) {
                if (!assignedDays.has(d)) chips += `<span class="aduty-chip">${d} ${shortMon}</span>`;
            }
            document.getElementById('duty-unassigned').innerHTML = chips || '<p class="aduty-none">All dates assigned</p>';

            const byMid = {};
            Object.entries(duty).forEach(([dk, mid]) => { (byMid[mid] = byMid[mid] || []).push(dk); });
            document.getElementById('duty-members').innerHTML = mids.map(mid => {
                const name = (members[mid] || {}).name || 'Unknown';
                const days = (byMid[mid] || []).sort();
                const body = days.length
                    ? `<div class="aduty-chips">` + days.map(dk => `<span class="aduty-chip mine">${parseInt(dk.slice(8, 10), 10)} ${shortMon}</span>`).join('') + `</div>`
                    : `<p class="aduty-none">No dates yet — tap edit to assign</p>`;
                return `<div class="aduty-member">
                    <div class="aduty-member-top">
                        <span class="material-icons-round person">person</span>
                        <strong>${this.esc(name)}</strong>
                        <span class="aduty-days">${days.length} day${days.length === 1 ? '' : 's'}</span>
                        <button class="icon-btn red" onclick="App.openDutyEditor('${mid}')"><span class="material-icons-round">edit_calendar</span></button>
                        ${days.length ? `<button class="icon-btn dark" onclick="App.clearDuty('${mid}')"><span class="material-icons-round">delete</span></button>` : ''}
                    </div>
                    ${body}
                </div>`;
            }).join('') || '<p class="empty-state">No members</p>';
        } catch (e) { console.error('loadDuty error:', e); }
    },

    async openDutyEditor(mid) {
        if (!this.messId) return;
        const now = new Date();
        const month = this.mk(now);
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const mSnap = await db.ref(`messes/${this.messId}/members/${mid}/name`).once('value');
        const dutySnap = await db.ref(`messes/${this.messId}/bazarDuty`).once('value');
        const dutyAll = dutySnap.val() || {};
        const duty = {};
        Object.entries(dutyAll).forEach(([dk, m]) => { if (dk.startsWith(month)) duty[dk] = m; });
        this.dutyEdit = { mid, month, daysInMonth, name: mSnap.val() || 'Member', duty };
        this.renderDutyEditor();
        this.openModal();
    },

    renderDutyEditor() {
        const { mid, month, daysInMonth, name, duty } = this.dutyEdit;
        let chips = '';
        for (let d = 1; d <= daysInMonth; d++) {
            const dk = `${month}-${String(d).padStart(2, '0')}`;
            const assigned = duty[dk];
            const cls = assigned === mid ? 'mine' : (assigned ? 'taken' : '');
            chips += assigned && assigned !== mid
                ? `<span class="aduty-pick ${cls}">${d}</span>`
                : `<button class="aduty-pick ${cls}" onclick="App.toggleDutyDay('${dk}')">${d}</button>`;
        }
        document.getElementById('modal-title').textContent = `Assign dates — ${name}`;
        document.getElementById('modal-body').innerHTML = `
            <div class="aduty-legend"><span><i style="background:#0b3d91"></i>yours</span><span><i style="background:transparent;border:1px dashed #888"></i>taken (tap to take over)</span></div>
            <div class="aduty-pick-grid">${chips}</div>`;
        document.getElementById('modal-footer').innerHTML = `<button class="btn-modal-add" onclick="App.closeModal();App.loadDuty()">Done</button>`;
    },

    async toggleDutyDay(dk) {
        const { mid, duty } = this.dutyEdit;
        try {
            if (duty[dk] === mid) {
                delete duty[dk];
                await db.ref(`messes/${this.messId}/bazarDuty/${dk}`).remove();
            } else {
                duty[dk] = mid;
                await db.ref(`messes/${this.messId}/bazarDuty/${dk}`).set(mid);
            }
            this.renderDutyEditor();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async clearDuty(mid) {
        if (!confirm('Remove all cost dates for this member?')) return;
        try {
            const now = new Date();
            const month = this.mk(now);
            const snap = await db.ref(`messes/${this.messId}/bazarDuty`).once('value');
            const removals = [];
            snap.forEach(s => { if (s.key.startsWith(month) && s.val() === mid) removals.push(db.ref(`messes/${this.messId}/bazarDuty/${s.key}`).remove()); });
            await Promise.all(removals);
            this.loadDuty(); this.toast('Dates cleared', 'success');
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    // ==================== FLAT PAGE ====================
    switchFlatTab(tab) {
        document.querySelectorAll('.aflat-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        document.getElementById('flat-tab-members').style.display = tab === 'members' ? '' : 'none';
        document.getElementById('flat-tab-peoples').style.display = tab === 'peoples' ? '' : 'none';
        document.getElementById('flat-tab-permissions').style.display = tab === 'permissions' ? '' : 'none';
        if (tab === 'peoples' && this._flatMembers) this.loadFlatPeoples(this._flatMembers);
        if (tab === 'permissions' && this._flatMembers) this.loadFlatPermissions(this._flatMembers);
        this._currentFlatTab = tab;
    },
    _setupFlatTabSwipe() {
        const content = document.getElementById('page-members');
        if (!content || content._flatSwipeSetup) return;
        content._flatSwipeSetup = true;
        const tabOrder = ['members', 'peoples', 'permissions'];
        let startX = 0, startY = 0, swiping = false;
        content.addEventListener('touchstart', e => {
            if (e.touches.length !== 1 || this.currentPage !== 'members') return;
            const t = e.touches[0];
            startX = t.clientX; startY = t.clientY; swiping = true;
        }, { passive: true });
        content.addEventListener('touchend', e => {
            if (!swiping || this.currentPage !== 'members') return;
            swiping = false;
            const t = e.changedTouches[0];
            const dx = t.clientX - startX;
            const dy = t.clientY - startY;
            if (Math.abs(dx) < 80 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
            const cur = this._currentFlatTab || 'members';
            const idx = tabOrder.indexOf(cur);
            if (dx < 0 && idx < tabOrder.length - 1) this.switchFlatTab(tabOrder[idx + 1]);
            else if (dx > 0 && idx > 0) this.switchFlatTab(tabOrder[idx - 1]);
        }, { passive: true });
    },

    _fitFlatValues() {
        const fit = (el, start) => {
            if (!el || !el.clientWidth) return;
            el.style.whiteSpace = 'nowrap';
            el.style.overflow = 'hidden';
            el.style.textOverflow = 'ellipsis';
            let size = start;
            el.style.fontSize = size + 'px';
            while (size > 9 && el.scrollWidth > el.clientWidth) { size -= 1; el.style.fontSize = size + 'px'; }
        };
        // Manager name and month share the dashboard's size (see _fitHeroText).
        this._fitHeroText();
        fit(document.getElementById('flat-mess-code'), 15);
        if (!this._fitBound) {
            this._fitBound = true;
            window.addEventListener('resize', () => { clearTimeout(this._fitT); this._fitT = setTimeout(() => this._fitFlatValues(), 150); });
        }
    },

    async loadFlat() {
        if (!this.messId) return;
        const loadToken = this._flatLoadToken = (this._flatLoadToken || 0) + 1;
        const selMonth = this.getSelMonth();
        try {
            const s = await this._dbGet(`messes/${this.messId}/settings`, 'settings');
            document.getElementById('flat-mess-name').textContent = s.messName || 'My Mess';
            document.getElementById('flat-mess-code').textContent = s.messCode || '------';
            const flatMonthEl = document.getElementById('flat-month');
            if (flatMonthEl) flatMonthEl.textContent = this.fmtMonth(selMonth.date);

            const members = await this._dbGet(`messes/${this.messId}/members`, 'members');
            this._flatMembers = members;
            const mids = Object.keys(members).filter(id => id.startsWith('member_') || !(members[id] || {}).role).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
            // The Manager box shows the manager picked for the selected month,
            // the same person the dashboard card and its picker work with.
            const monthManagers = await this._dbGet(`messes/${this.messId}/monthManagers`, 'monthManagers');
            // A slow read for an older month must not overwrite a newer pick:
            // keep the month label and the manager from the same load.
            if (this._flatLoadToken !== loadToken) return;
            const monthMgr = (monthManagers && monthManagers[selMonth.key]) || null;
            this._monthManager = monthMgr;
            let managerName = this._currentLang === 'bn' ? 'সেট হয়নি' : 'Not set';
            if (monthMgr && (monthMgr.name || monthMgr.memberId)) managerName = monthMgr.name || (members[monthMgr.memberId] || {}).name || monthMgr.memberId;
            document.getElementById('flat-manager-name').textContent = managerName;
            this._fitFlatValues();
            this._syncRenameAccess();

            document.getElementById('flat-member-count').textContent = mids.length;
            const canManage = this.userRole === 'admin' || this.canDo('manage');
            const addRow = document.getElementById('flat-add-row');
            const addHint = document.getElementById('flat-add-hint');
            if (addRow) addRow.style.display = canManage ? '' : 'none';
            if (addHint) addHint.style.display = canManage ? '' : 'none';
            const list = document.getElementById('flat-member-list');
            if (!mids.length) { list.innerHTML = '<p class="empty-state" style="padding:20px;text-align:center;color:#999">No members yet</p>'; }
            else {
                list.innerHTML = mids.map(id => {
                    const m = members[id] || {};
                    return `<div class="aflat-member-item">
                        <span class="name">${this.esc(m.name || 'Unknown')}</span>
                        ${canManage ? `<button class="aflat-remove" onclick="App.removeFlatMember('${id}')"><span class="material-icons-round">close</span></button>
                        <button class="aflat-remove" onclick="App.editFlatMember('${id}','${this.esc(m.name || '')}')"><span class="material-icons-round">edit</span></button>` : ''}
                    </div>`;
                }).join('');
            }

            document.getElementById('flat-add-member-input').value = '';
            document.getElementById('flat-name-count').textContent = '0/20';
            document.getElementById('flat-add-member-input').oninput = function() {
                document.getElementById('flat-name-count').textContent = this.value.length + '/20';
            };

            this.loadFlatPeoples(members);
            this.loadFlatPermissions(members);
        } catch (e) { console.error('loadFlat error:', e); }
    },

    async addFlatMember() {
        this._hintOffline();
        if (!this.checkPerm('manage')) return;
        const inp = document.getElementById('flat-add-member-input');
        const name = inp.value.trim();
        if (!name) { this.toast('Enter a name', 'error'); return; }
        if (!/^[a-zA-Z0-9 ]+$/.test(name)) { this.toast('Letters, numbers & spaces only', 'error'); return; }
        try {
            const mSnap = await db.ref(`messes/${this.messId}/members`).once('value');
            const members = mSnap.val() || {};
            const exists = Object.values(members).some(m => m && m.name && m.name.toLowerCase() === name.toLowerCase());
            if (exists) { this.toast('Name already exists', 'error'); return; }
            const tempId = 'member_' + Date.now();
            await db.ref(`messes/${this.messId}/members/${tempId}`).set({ name, addedBy: this.currentUser.uid, addedAt: Date.now() });
            this.toast('Member added!', 'success');
            this._cacheClearAll();
            this.loadFlat();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    // Same sheet as "Edit" on the mess card: the field opens with the current
    // name filled in and selected, instead of the phone's empty prompt.
    editFlatMember(id, currentName) {
        if (!this.checkPerm('manage')) return;
        this._hintOffline();
        const bn = this._currentLang === 'bn';
        this._renameMemberId = id;
        document.getElementById('modal-title').textContent = bn ? 'সদস্যের নতুন নাম লিখুন:' : 'Enter updated member name:';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group rename-group">
                <input type="text" id="member-name-input" maxlength="40" autocomplete="off"
                    value="${this.esc(currentName || '')}" placeholder="${bn ? 'সদস্যের নাম লিখুন' : 'Member name'}">
            </div>`;
        document.getElementById('modal-footer').innerHTML = `
            <button class="btn-modal-cancel" onclick="App.closeModal()">${bn ? 'বাতিল' : 'Cancel'}</button>
            <button class="btn-modal-add" onclick="App.saveMemberName()">${bn ? 'সেভ' : 'Save'}</button>`;
        this.openModal();
        document.getElementById('modal').classList.add('rename-mode');
        setTimeout(() => {
            const inp = document.getElementById('member-name-input');
            if (!inp) return;
            try { inp.focus(); inp.setSelectionRange(0, inp.value.length); } catch (e) { /* ignore */ }
        }, 80);
    },

    async saveMemberName() {
        const id = this._renameMemberId;
        const inp = document.getElementById('member-name-input');
        const name = inp ? inp.value.trim() : '';
        const bn = this._currentLang === 'bn';
        if (!id) { this.closeModal(); return; }
        if (!name) { this.toast(bn ? 'সদস্যের নাম লিখুন' : 'Enter a member name', 'error'); return; }
        try {
            await db.ref(`messes/${this.messId}/members/${id}/name`).set(name);
            this._cacheClearAll();
            this.closeModal();
            this.loadFlat();
            this.toast(bn ? 'সদস্যের নাম আপডেট হয়েছে' : 'Member updated', 'success');
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async removeFlatMember(id) {
        if (!this.checkPerm('manage')) return;
        const m = (this._flatMembers || {})[id] || {};
        const name = m.name || 'Unknown';
        if (!confirm(`Remove "${name}" from mess?\n\nThis will permanently delete ALL their data:\n• All meals\n• All expenses\n• All deposits\n• Meal history\n\nThis cannot be undone.`)) return;
        try {
            const prefix = `messes/${this.messId}`;
            const snap = await db.ref(prefix).once('value');
            const messData = snap.val() || {};
            const updates = {};
            updates[`${prefix}/members/${id}`] = null;
            Object.entries(messData.meals || {}).forEach(([date, members]) => {
                if (members && members[name]) updates[`${prefix}/meals/${date}/${name}`] = null;
            });
            Object.entries(messData.bazarItems || {}).forEach(([key, item]) => {
                if (!item) return;
                if (item.memberId === name || item.doneBy === name) updates[`${prefix}/bazarItems/${key}`] = null;
                if (Array.isArray(item.splitWith) && item.splitWith.includes(name)) {
                    const nw = item.splitWith.filter(n => n !== name);
                    updates[`${prefix}/bazarItems/${key}/splitWith`] = nw.length ? nw : null;
                }
            });
            Object.entries(messData.deposits || {}).forEach(([key, dep]) => {
                if (dep && dep.memberId === name) updates[`${prefix}/deposits/${key}`] = null;
            });
            Object.entries(messData.mealHistory || {}).forEach(([key, h]) => {
                if (h && h.member === name) updates[`${prefix}/mealHistory/${key}`] = null;
            });
            await db.ref().update(updates);
            this._cacheClearAll();
            this.toast('Member removed with all data', 'success');
            this.loadFlat();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async deleteMessFully(messId) {
        try {
            const mSnap = await db.ref(`messes/${messId}/members`).once('value');
            const members = mSnap.val() || {};
            const myUid = this.myKey();
            const updates = {};
            updates[`messes/${messId}`] = null;
            if (this.messCode) updates[`messCodes/${this.messCode}`] = null;
            updates[`users/${myUid}/messes/${messId}`] = null;
            updates[`users/${myUid}/currentMess`] = null;
            await db.ref().update(updates);
            // Best effort: clean the other members' indexes. Their own app also
            // self-heals when it notices the mess/membership is gone.
            Object.keys(members).forEach(uid => {
                if (uid === myUid || uid.startsWith('member_')) return;
                db.ref(`users/${uid}/messes/${messId}`).remove().catch(() => {});
                db.ref(`users/${uid}/currentMess`).once('value').then(s => {
                    if (s.val() === messId) return db.ref(`users/${uid}/currentMess`).remove();
                }).catch(() => {});
            });
            return true;
        } catch (e) { console.error('deleteMessFully error:', e); return false; }
    },

    async loadFlatPeoples(members) {
        if (!this.messId) return;
        const div = document.getElementById('flat-peoples-list');
        try {
            const mids = Object.keys(members);
            const rawUsers = mids.filter(id => !id.startsWith('member_') && (members[id] || {}).status !== 'pending');
            // One row per person: collapse leftover rows that share an e-mail
            // (older builds keyed members by uid), preferring the admin row, then
            // the e-mail-keyed record itself.
            const rank = id => (((members[id] || {}).role === 'admin') ? 2 : 0) + (id === this._emailKey((members[id] || {}).email) ? 1 : 0);
            const byEmail = new Map();
            const noEmail = [];
            rawUsers.forEach(id => {
                const k = this._emailKey((members[id] || {}).email);
                if (!k) { noEmail.push(id); return; }
                const cur = byEmail.get(k);
                if (!cur || rank(id) > rank(cur)) byEmail.set(k, id);
            });
            const appUsers = Array.from(byEmail.values()).concat(noEmail);
            appUsers.sort((a, b) => ((members[a] || {}).name || '').localeCompare((members[b] || {}).name || ''));
            document.getElementById('flat-peoples-count').textContent = appUsers.length;
            if (!appUsers.length) { div.innerHTML = '<p class="empty-state" style="padding:20px;text-align:center;color:#999">No peoples have joined yet</p>'; return; }
            const colors = ['#E53935','#1565C0','#2E7D32','#FF9800','#7B1FA2','#00838F'];
            // The manager in this list is the one for the selected month — the
            // same value the dashboard shows — so the badge and the buttons here
            // always agree with the month the app is working in.
            const monthKey = this.getSelMonth().key;
            let monthMgrs = {};
            try { const mmSnap = await db.ref(`messes/${this.messId}/monthManagers`).once('value'); monthMgrs = mmSnap.val() || {}; } catch (e) {}
            const monthMgr = monthMgrs[monthKey] || null;
            // While this month has no manager every member may take it or promote
            // someone; once it has one, that manager (or someone with the manage
            // permission) is the one promoting others and stepping down.
            const iAmMonthMgr = !!(monthMgr && monthMgr.memberId === this.myKey());
            // The buttons below depend on the permissions, so make sure they are
            // loaded: a render that beats loadMyPerms() would hide Remove from a
            // member who does have Manage People & Members.
            if (!this._permsLoaded) { try { await this.loadMyPerms(); } catch (e) {} }
            let html = '';
            const personAvatars = [];
            for (let i = 0; i < appUsers.length; i++) {
                const id = appUsers[i];
                const m = members[id] || {};
                let u = {};
                try { const uSnap = await db.ref(`users/${id}`).once('value'); u = uSnap.val() || {}; } catch (e) {}
                const initial = ((m.name || u.name || '?')[0] || '?').toUpperCase();
                const color = colors[i % colors.length];
                const email = u.email || m.email || '';
                const isYou = id === this.myKey() || id === (this.currentUser ? this.currentUser.uid : '');
                // Gmail photo synced by refreshUserProfile(), with the older
                // uploaded picture as fallback for accounts without one.
                const localPhoto = isYou ? this._gmailPhotoUrl(this.currentUser) : '';
                const profilePic = localPhoto || u.photoURL || u.profilePicture || '';
                // Painted after the list is in the DOM by the same helper the
                // Settings avatar uses, so the picture refreshes and caches the
                // same way (cache-busted URL on a profile re-read).
                personAvatars.push({ url: profilePic, initial: initial, own: isYou, bust: isYou ? (this._lastProfileRefreshAt || 0) : 0 });
                let actionsHtml = '';
                const canManage = this.userRole === 'admin' || this.canDo('manage');
                const isMonthMgr = !!(monthMgr && monthMgr.memberId === id);
                if (isYou) {
                    // Your own row: leave, and either take this month's manager
                    // seat (while it is empty) or step down from it.
                    actionsHtml = `<div class="fp-actions">
                        <button class="fp-btn fp-btn-red" onclick="event.stopPropagation();App.leaveMess()">Leave</button>
                        ${isMonthMgr
                            ? `<button class="fp-btn fp-btn-yellow" onclick="event.stopPropagation();App.stepDownMonthManager()">Step Down as Manager</button>`
                            : (!monthMgr ? `<button class="fp-btn fp-btn-green" onclick="event.stopPropagation();App.becomeManager()">Become Manager</button>` : '')}
                    </div>`;
                } else {
                    const showRemove = canManage;
                    const showPromote = this.userRole === 'admin' || iAmMonthMgr || !monthMgr;
                    if (showRemove || showPromote) {
                        actionsHtml = `<div class="fp-actions">
                            ${showRemove ? `<button class="fp-btn fp-btn-red" onclick="event.stopPropagation();App.removePerson('${id}','${this.esc(m.name||'')}')">Remove</button>` : ''}
                            ${showPromote ? `<button class="fp-btn fp-btn-green" onclick="event.stopPropagation();App.promoteToManager('${id}','${this.esc(m.name||'')}')">Promote to Manager</button>` : ''}
                        </div>`;
                    }
                }
                html += `<div class="aflat-people-item" onclick="App._toggleHistCard(this)">
                    <div class="aflat-people-avatar" style="background:${color}">${initial}</div>
                    <div class="aflat-people-info">
                        <h4>${this.esc(m.name || 'Unknown')} ${isMonthMgr ? '<span class="role-badge">(Manager' + (isYou ? ', You' : '') + ')</span>' : ''}</h4>
                        <div class="email">${this.esc(email)}</div>
                    </div>
                    <span class="material-icons-round chevron">expand_more</span>
                    ${actionsHtml}
                </div>`;
            }
            div.innerHTML = html;
            // Letter first, then the Gmail photo once it decodes.
            const avatarEls = div.querySelectorAll('.aflat-people-avatar');
            personAvatars.forEach((a, i) => {
                if (avatarEls[i]) this._applyAvatarPhoto(avatarEls[i], a.url, a.initial, a.bust, a.own);
            });
        } catch (e) { console.error('loadFlatPeoples error:', e); }
    },

    stepDownManager() {
        const lang = this._currentLang || 'en';
        const msg = lang === 'bn' ? 'আপনি কি সত্যিই ম্যানেজার পদ ছাড়তে চান? নতুন কেউ ম্যানেজার না হওয়া পর্যন্ত এই মেসে আর কোনো ম্যানেজার থাকবে না।' : 'Step down as manager? Until someone becomes manager again, this mess will have no manager.';
        const body = document.getElementById('modal-body');
        body.innerHTML = `<p style="margin:0;font-size:15px">${msg}</p><div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">${lang === 'bn' ? 'বাতিল' : 'Cancel'}</button><button class="btn-danger" onclick="App.closeModal();App._doStepDownManager()">${lang === 'bn' ? 'কনফার্ম' : 'Confirm'}</button></div>`;
        document.getElementById('modal-title').textContent = lang === 'bn' ? 'ম্যানেজার পদ ছাড়ুন' : 'Step Down as Manager';
        this.openModal();
        document.getElementById('modal').classList.add('confirm-mode');
    },

    async _doStepDownManager() {
        if (!this.messId || !this.currentUser) return;
        const uid = this.myKey();
        try {
            const updates = {};
            updates[`messes/${this.messId}/members/${uid}/role`] = 'member';
            updates[`messes/${this.messId}/permissions/${uid}`] = null;
            await db.ref().update(updates);
            this.userRole = 'member';
            try { localStorage.setItem(`mess_role_${this.messId}`, 'member'); } catch (e) {}
            try { await this.loadMyPerms(true); } catch (e) {}
            this.toast(this._currentLang === 'bn' ? 'আপনি ম্যানেজার পদ ছেড়েছেন' : 'You stepped down as manager', 'success');
            this.loadFlat();
            try { this.loadDashboard(); } catch (e) {}
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    becomeManager() {
        if (!this.messId || !this.currentUser) return;
        const lang = this._currentLang || 'en';
        const q = lang === 'bn' ? 'আপনি কি এই মাসের ম্যানেজার হতে চান?' : 'Become the manager for this month?';
        if (!confirm(q)) return;
        this._saveMonthManager(this.myKey(), this.currentUser.displayName || 'Member');
    },

    async promoteToManager(uid, name) {
        if (!this.messId || !this.currentUser) return;
        // An empty month can be handed to anyone by any member; once a manager is
        // set only that manager or an admin may change who holds it.
        const sm = this.getSelMonth();
        let mgr = null;
        try { const s = await db.ref(`messes/${this.messId}/monthManagers/${sm.key}`).once('value'); mgr = s.val() || null; } catch (e) { mgr = null; }
        if (mgr && this.userRole !== 'admin' && mgr.memberId !== this.myKey()) return;
        const lang = this._currentLang || 'en';
        const who = name || 'this member';
        const q = lang === 'bn' ? `${who} কে এই মাসের ম্যানেজার করবেন?` : `Make ${who} the manager for this month?`;
        if (!confirm(q)) return;
        this._saveMonthManager(uid, who);
    },

    // Manager for the selected month, stored under the mess (monthManagers/<month>)
    // so this list and the dashboard picker read and write the same value.
    async _saveMonthManager(memberId, name) {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const row = {
            memberId,
            name: name || 'Member',
            month: sm.key,
            updatedAt: Date.now(),
            updatedBy: this.currentUser?.displayName || ''
        };
        try {
            await db.ref(`messes/${this.messId}/monthManagers/${sm.key}`).set(row);
            this._monthManager = row;
            const cached = this._cacheGet('monthManagers') || {};
            cached[sm.key] = row;
            this._cacheSet('monthManagers', cached);
            this._setManagerRights(memberId, sm.key);
            const lang = this._currentLang || 'en';
            const mine = memberId === this.myKey();
            this.toast(lang === 'bn'
                ? (mine ? 'আপনি এই মাসের ম্যানেজার' : 'এই মাসের ম্যানেজার সেট হয়েছে')
                : (mine ? 'You are the manager for this month' : 'Manager set for this month'), 'success');
            this.loadFlat();
            try { this.loadDashboard(); } catch (e) {}
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    stepDownMonthManager() {
        if (!this.messId) return;
        const lang = this._currentLang || 'en';
        const q = lang === 'bn'
            ? 'এই মাসের ম্যানেজার পদ ছাড়বেন? কেউ ম্যানেজার না হওয়া পর্যন্ত এই মাসে আর ম্যানেজার থাকবে না।'
            : 'Step down as manager for this month? Until someone is picked, this month will have no manager.';
        if (!confirm(q)) return;
        this._doStepDownMonthManager();
    },

    async _doStepDownMonthManager() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        try {
            await db.ref(`messes/${this.messId}/monthManagers/${sm.key}`).remove();
            this._monthManager = null;
            const cached = this._cacheGet('monthManagers') || {};
            delete cached[sm.key];
            this._cacheSet('monthManagers', cached);
            this._setManagerRights(null, sm.key);
            const lang = this._currentLang || 'en';
            this.toast(lang === 'bn' ? 'আপনি এই মাসের ম্যানেজার পদ ছেড়েছেন' : 'You stepped down as manager for this month', 'success');
            this.loadFlat();
            try { this.loadDashboard(); } catch (e) {}
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async requestStepDown(managerUid) {
        if (!this.messId || !this.currentUser) return;
        const uid = this.myKey();
        if (uid === managerUid) return;
        try {
            const snap = await db.ref(`messes/${this.messId}/managerRequests/${uid}`).once('value');
            if (snap.exists()) { this.toast('Request already sent to the manager', 'info'); return; }
            await db.ref(`messes/${this.messId}/managerRequests/${uid}`).set({
                name: this.currentUser.displayName || 'Member',
                email: this.currentUser.email || '',
                requestedAt: Date.now()
            });
            this.toast('Request sent to the manager', 'success');
            this.loadFlat();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async resolveStepDownRequest(requesterUid, accept) {
        if (!this.messId || !this.currentUser) return;
        if (this.userRole !== 'admin') { this.toast('Only the manager can respond to this request', 'error', 'toast-perm'); return; }
        try {
            const reqSnap = await db.ref(`messes/${this.messId}/managerRequests/${requesterUid}`).once('value');
            const req = reqSnap.val() || {};
            await db.ref(`messes/${this.messId}/managerRequests/${requesterUid}`).remove();
            if (!accept) {
                this.toast('Request dismissed', 'success');
                try { this.loadDashboard(); } catch (e) {}
                return;
            }
            const uid = this.myKey();
            const updates = {};
            updates[`messes/${this.messId}/members/${uid}/role`] = 'member';
            updates[`messes/${this.messId}/permissions/${uid}`] = null;
            await db.ref().update(updates);
            this.userRole = 'member';
            try { localStorage.setItem(`mess_role_${this.messId}`, 'member'); } catch (e) {}
            try { await this.loadMyPerms(true); } catch (e) {}
            this.toast(req.name ? `You stepped down as manager (${req.name} requested)` : 'You stepped down as manager', 'success');
            try { this.loadDashboard(); } catch (e) {}
            try { this.loadFlat(); } catch (e) {}
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async removePerson(uid, name) {
        if (!this.checkPerm('manage')) return;
        if (!confirm(`Remove ${name} from mess?\n\nTheir meal/expense data will remain in the mess.`)) return;
        try {
            const updates = {};
            updates[`messes/${this.messId}/members/${uid}`] = null;
            updates[`messes/${this.messId}/permissions/${uid}`] = null;
            updates[`users/${uid}/messes/${this.messId}`] = null;
            await db.ref().update(updates);
            if (uid === this.myKey()) this._userMessesCacheUpdate(this.messId, null);
            const mSnap = await db.ref(`messes/${this.messId}/members`).once('value');
            const remaining = Object.keys(mSnap.val() || {}).filter(id => !id.startsWith('member_'));
            if (!remaining.length) {
                const ok = await this.deleteMessFully(this.messId);
                if (ok) {
                    this.toast('Last person removed — mess deleted', 'success');
                    this.messId = null; this.messCode = null; this.messName = null;
                    this.loadMyMesses();
                    return;
                }
            }
            this.toast('Removed!', 'success');
            this.loadFlat();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async loadFlatPermissions(members) {
        if (!this.messId) return;
        const div = document.getElementById('flat-permissions-list');
        if (!div) return;
        try {
            const allKeys = Object.keys(members);
            const mids = allKeys.filter(id => !id.startsWith('member_') && (members[id] || {}).status !== 'pending');
            mids.sort((a, b) => ((members[a] || {}).name || '').localeCompare((members[b] || {}).name || ''));
            if (!mids.length) { div.innerHTML = '<p class="empty-state" style="padding:20px;text-align:center;color:#999">No people to set permissions for</p>'; return; }
            const pSnap = await db.ref(`messes/${this.messId}/permissions`).once('value');
            const perms = pSnap.val() || {};
            const permKeys = ['bazarEntry', 'moneyManage', 'mealEntry', 'togglePerms', 'manage'];
            const permLabels = ['Manage Expenses', 'Manage Deposits', 'Manage Meals', 'Manage Permissions', 'Manage People & Members'];
            const colors = ['#E53935','#1565C0','#2E7D32','#FF9800','#7B1FA2','#00838F'];
            const iAmAdmin = this.userRole === 'admin';
            const iCanToggle = iAmAdmin || this.canDo('togglePerms');
            const uid = this.myKey();
            // Each person's Gmail photo: the same picture the Settings card
            // shows, read from their account record.
            const photos = {};
            await Promise.all(mids.map(async (pid) => {
                let pu = {};
                try { const s = await db.ref(`users/${pid}`).once('value'); pu = s.val() || {}; } catch (e) {}
                const local = pid === uid ? this._gmailPhotoUrl(this.currentUser) : '';
                photos[pid] = local || pu.photoURL || pu.profilePicture || '';
            }));
            let html = '';
            const personAvatars = [];
            for (let i = 0; i < mids.length; i++) {
                const id = mids[i];
                const m = members[id] || {};
                const isAdmin = m.role === 'admin';
                const initial = ((m.name || '?')[0] || '?').toUpperCase();
                const color = colors[i % colors.length];
                const userPerms = perms[id] || {};
                const isMe = id === uid;
                personAvatars.push({ url: photos[id] || '', initial: initial, own: isMe, bust: isMe ? (this._lastProfileRefreshAt || 0) : 0 });
                let checks = '';
                for (let j = 0; j < permKeys.length; j++) {
                    const k = permKeys[j];
                    // Manage Expenses defaults to on; 'Manage Meals' covers mealEntry + legacy mealEdit;
                    // 'Manage Permissions' covers togglePerms + elecManage.
                    const checked = k === 'bazarEntry' ? userPerms.bazarEntry !== false
                        : (!!userPerms[k] || (k === 'mealEntry' && !!userPerms['mealEdit']) || (k === 'togglePerms' && !!userPerms['elecManage']));
                    const canClick = iCanToggle && !isAdmin && !isMe;
                    checks += `<div class="aflat-perm-row">
                        <span class="aflat-perm-label">${permLabels[j]}</span>
                        <div class="aflat-perm-switch ${checked ? 'checked' : ''}" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${permLabels[j]}" tabindex="0" onclick="App.togglePerm('${id}','${k}',this)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();App.togglePerm('${id}','${k}',this);}" ${!canClick ? 'style="pointer-events:none;opacity:.5"' : ''}>
                            <span class="aflat-perm-knob"></span>
                        </div>
                    </div>`;
                }
                html += `<div class="aflat-perm-card">
                    <div class="aflat-perm-top">
                        <div class="aflat-perm-avatar" style="background:${color}">${initial}</div>
                        <div class="aflat-perm-name">${this.esc(m.name || 'Unknown')} ${isAdmin ? '<span class="role-badge">(Manager' + (isMe ? ', You' : '') + ')</span>' : ''}</div>
                    </div>
                    <div class="aflat-perm-list">${checks}</div>
                </div>`;
            }
            div.innerHTML = html;
            const avatarEls = div.querySelectorAll('.aflat-perm-avatar');
            personAvatars.forEach((a, i) => {
                if (avatarEls[i]) this._applyAvatarPhoto(avatarEls[i], a.url, a.initial, a.bust, a.own);
            });
        } catch (e) { console.error('loadFlatPermissions error:', e); div.innerHTML = '<p class="empty-state" style="padding:20px;text-align:center;color:red">Error: ' + e.message + '</p>'; }
    },

    async togglePerm(uid, key, el) {
        if (!this.messId) return;
        if (!this.checkPerm('togglePerms')) return;
        if (uid === this.myKey() || uid === this.currentUser.uid) { this.toast("Can't change own permissions", 'error'); return; }
        try {
            const isChecked = el.classList.toggle('checked');
            el.setAttribute('aria-checked', isChecked ? 'true' : 'false');
            const updates = {};
            updates[`messes/${this.messId}/permissions/${uid}/${key}`] = isChecked;
            // 'Manage Meals' is one row backed by two stored keys (mealEntry + mealEdit).
            if (key === 'mealEntry') updates[`messes/${this.messId}/permissions/${uid}/mealEdit`] = isChecked;
            // 'Manage Permissions' is one row backed by two stored keys (togglePerms + elecManage).
            if (key === 'togglePerms') updates[`messes/${this.messId}/permissions/${uid}/elecManage`] = isChecked;
            await db.ref().update(updates);
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    _userPerms: {},
    _permsLoaded: false,
    async loadMyPerms(force) {
        if (!this.messId || !this.currentUser) return;
        const cacheKey = `perms_${this.messId}_${this.currentUser.uid}`;
        const offline = this._offline();
        const cachedRaw = localStorage.getItem(cacheKey);
        if (!offline && !force && cachedRaw !== null) {
            // Cache-first: permissions render instantly, verified in background.
            try { this._userPerms = JSON.parse(cachedRaw); } catch (e) { this._userPerms = {}; }
            this._permsLoaded = true;
            db.ref(`messes/${this.messId}/members/${this.myKey()}`).once('value').then(ms => {
                const m = ms.val() || {};
                if (m.role === 'admin') {
                    this._userPerms = null;
                    try { localStorage.setItem(cacheKey, 'null'); } catch (e) {}
                    return;
                }
                db.ref(`messes/${this.messId}/permissions/${this.myKey()}`).once('value').then(ps => {
                    this._userPerms = ps.val() || {};
                    try { localStorage.setItem(cacheKey, JSON.stringify(this._userPerms)); } catch (e) {}
                }).catch(() => {});
            }).catch(() => {});
            return;
        }
        try {
            if (!offline) {
                const membersSnap = await db.ref(`messes/${this.messId}/members/${this.myKey()}`).once('value');
                const m = membersSnap.val() || {};
                if (m.role === 'admin') { this._userPerms = null; this._permsLoaded = true; try { localStorage.setItem(cacheKey, JSON.stringify(null)); } catch (e) {} return; }
                const permSnap = await db.ref(`messes/${this.messId}/permissions/${this.myKey()}`).once('value');
                this._userPerms = permSnap.val() || {};
                try { localStorage.setItem(cacheKey, JSON.stringify(this._userPerms)); } catch (e) {}
            } else {
                try { this._userPerms = JSON.parse(localStorage.getItem(cacheKey) || '{}'); } catch (e2) { this._userPerms = {}; }
            }
        } catch (e) {
            try { this._userPerms = JSON.parse(localStorage.getItem(cacheKey) || '{}'); } catch (e2) { this._userPerms = {}; }
        }
        this._permsLoaded = true;
        try { this._applyRenameAccess(); } catch (e) {}
    },
    canDo(key) {
        if (!this._permsLoaded) return false;
        if (this._userPerms === null) return true;
        // 'Manage Expenses' is enabled by default; only an explicit false revokes it.
        if (key === 'bazarEntry') return this._userPerms.bazarEntry !== false;
        // 'Manage Meals' is stored as mealEntry (+ legacy mealEdit).
        if (key === 'mealEntry') return !!(this._userPerms.mealEntry || this._userPerms.mealEdit);
        // 'Manage Permissions' also covers Manage Electricity (one combined row).
        if (key === 'elecManage') return !!(this._userPerms.elecManage || this._userPerms.togglePerms);
        return !!this._userPerms[key];
    },
    /* One message for every refused write: Firebase answers a rule block with
       "PERMISSION_DENIED: Permission denied", which reads like a crash to users. */
    errText(e, fallback) {
        const msg = String((e && e.message) || '');
        const code = String((e && e.code) || '');
        if (/permission[-_ ]?denied/i.test(code + ' ' + msg)) return "You don't have permission to do this.";
        if (msg) return 'Error: ' + msg;
        return fallback || 'Something went wrong. Please try again.';
    },
    checkPerm(key) {
        if (!this.canDo(key)) { this.toast("You don't have permission to do this.", 'error', 'toast-perm'); return false; }
        return true;
    },

    // Renaming the mess is the manager's job: the mess manager (admin), the
    // manager of the running month, or a People with 'Manage Permissions'.
    _renameMgrMine: false,
    _canRenameMess() {
        return this.userRole === 'admin' || this._renameMgrMine || this.canDo('togglePerms');
    },
    _applyRenameAccess() {
        const ok = this._canRenameMess();
        document.querySelectorAll('.mess-edit-btn').forEach(b => { b.style.display = ok ? '' : 'none'; });
    },
    // Reads who may rename and hides the Edit pills for everyone else. The
    // running month's manager is kept at managerRights/<memberId> so the
    // database rule can check it without knowing the month.
    async _syncRenameAccess() {
        if (!this.messId || !this.currentUser) return;
        const me = this.myKey();
        const ck = this.mk(new Date());
        let rights = null, current = null;
        try { const s = await db.ref(`messes/${this.messId}/managerRights`).once('value'); rights = s.val() || null; } catch (e) {}
        try { const s = await db.ref(`messes/${this.messId}/monthManagers/${ck}`).once('value'); current = s.val() || null; } catch (e) {}
        if (current && current.memberId === me && !rights) {
            try {
                rights = { memberId: me, month: ck, updatedAt: Date.now() };
                await db.ref(`messes/${this.messId}/managerRights`).set(rights);
            } catch (e) { rights = null; }
        }
        this._renameMgrMine = !!(rights && rights.memberId === me && rights.month === ck);
        if (this._permsLoaded) this._applyRenameAccess();
    },
    async _setManagerRights(memberId, monthKey) {
        if (!this.messId || monthKey !== this.mk(new Date())) return;
        try {
            if (memberId) await db.ref(`messes/${this.messId}/managerRights`).set({ memberId, month: monthKey, updatedAt: Date.now() });
            else await db.ref(`messes/${this.messId}/managerRights`).remove();
        } catch (e) { /* the rule may refuse a hand-over; the load sync retries it */ }
        this._syncRenameAccess();
    },

    timeAgo(d) {
        const diff = Math.floor((Date.now() - d.getTime()) / 1000);
        if (diff < 60) return 'just now';
        if (diff < 3600) return Math.floor(diff / 60) + ' min ago';
        if (diff < 86400) return Math.floor(diff / 3600) + ' hours ago';
        return Math.floor(diff / 86400) + ' days ago';
    },

    // Rename in the app's own sheet. The phone's native prompt opens empty, so
    // the name has to be typed again from the start; this one opens with the
    // current name filled in and selected.
    editMessName() {
        this._hintOffline();
        const lang = this._currentLang;
        if (!this._canRenameMess()) {
            this.toast(lang === 'bn' ? 'শুধু ম্যানেজার বা অনুমতি পরিচালনার অনুমতিপ্রাপ্ত ব্যক্তি মেসের নাম বদলাতে পারেন' : "Only the manager or a person with Manage Permissions can rename the mess", 'error', 'toast-perm');
            return;
        }
        const bn = lang === 'bn';
        document.getElementById('modal-title').textContent = bn ? 'মেসের নতুন নাম লিখুন:' : 'Enter updated mess name:';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group rename-group">
                <input type="text" id="mess-name-input" maxlength="40" autocomplete="off"
                    value="${this.esc(this.messName || '')}" placeholder="${bn ? 'মেসের নাম লিখুন' : 'Mess name'}">
            </div>`;
        document.getElementById('modal-footer').innerHTML = `
            <button class="btn-modal-cancel" onclick="App.closeModal()">${bn ? 'বাতিল' : 'Cancel'}</button>
            <button class="btn-modal-add" onclick="App.saveMessName()">${bn ? 'সেভ' : 'Save'}</button>`;
        this.openModal();
        document.getElementById('modal').classList.add('rename-mode');
        setTimeout(() => {
            const inp = document.getElementById('mess-name-input');
            if (!inp) return;
            try { inp.focus(); inp.setSelectionRange(0, inp.value.length); } catch (e) { /* ignore */ }
        }, 80);
    },

    async saveMessName() {
        if (!this._canRenameMess()) { this.closeModal(); return; }
        const inp = document.getElementById('mess-name-input');
        const name = inp ? inp.value.trim() : '';
        const bn = this._currentLang === 'bn';
        if (!name) { this.toast(bn ? 'মেসের নাম লিখুন' : 'Enter a mess name', 'error'); return; }
        if (name === (this.messName || '')) { this.closeModal(); return; }
        try {
            await db.ref(`messes/${this.messId}/settings/messName`).set(name);
            this.messName = name;
            const flatNameEl = document.getElementById('flat-mess-name');
            if (flatNameEl) flatNameEl.textContent = name;
            const dashNameEl = document.getElementById('dash-mess-name');
            if (dashNameEl) dashNameEl.textContent = name;
            this.closeModal();
            this.toast(bn ? 'মেসের নাম আপডেট হয়েছে' : 'Mess name updated', 'success');
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    dk(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); },
    mk(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); },
    fmtMonth(d) { return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); },
    fmtNum(n) { const r = Math.round((n || 0) * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); },

    _selYear: null,
    _selMonth: null,
    _monthManager: null,
    // The month picked on any page is remembered per mess, so a refresh keeps
    // the same month instead of jumping back to the current one.
    _selMonthStoreKey() { return 'mess_selmonth_' + this.messId; },
    _monthNowKey() { return 'mess_monthnow'; },
    // The real calendar month the app last ran in. Once it moves on, the month
    // that was open belongs to the past and the new month starts fresh.
    _syncSelMonthToNow() {
        const now = new Date();
        const cur = now.getFullYear() + '-' + now.getMonth();
        let seen = null;
        try { seen = localStorage.getItem(this._monthNowKey()); } catch (e) { /* ignore */ }
        if (seen === cur) return;
        this._selYear = null;
        this._selMonth = null;
        try { localStorage.removeItem(this._selMonthStoreKey()); } catch (e) { /* ignore */ }
        try { localStorage.setItem(this._monthNowKey(), cur); } catch (e) { /* ignore */ }
    },
    _restoreSelMonth() {
        this._selYear = null;
        this._selMonth = null;
        if (!this.messId) return;
        this._syncSelMonthToNow();
        // Reopening the app starts on the current month; only a refresh keeps
        // the month that was picked.
        if (!this._isPageReload()) {
            try { localStorage.removeItem(this._selMonthStoreKey()); } catch (e) { /* ignore */ }
            return;
        }
        try {
            const raw = localStorage.getItem(this._selMonthStoreKey());
            if (!raw) return;
            const p = JSON.parse(raw);
            if (!p || typeof p.y !== 'number' || typeof p.m !== 'number') return;
            const now = new Date();
            // A saved month in the future would hide every entry: use today.
            if (p.y > now.getFullYear() || (p.y === now.getFullYear() && p.m > now.getMonth())) return;
            this._selYear = p.y;
            this._selMonth = p.m;
        } catch (e) { /* ignore */ }
    },
    _saveSelMonth() {
        if (!this.messId) return;
        try { localStorage.setItem(this._selMonthStoreKey(), JSON.stringify({ y: this._selYear, m: this._selMonth })); } catch (e) { /* ignore */ }
    },
    getSelMonth() {
        const now = new Date();
        const y = this._selYear || now.getFullYear();
        const m = this._selMonth != null ? this._selMonth : now.getMonth();
        return { year: y, month: m, key: `${y}-${String(m + 1).padStart(2, '0')}`, date: new Date(y, m, 1) };
    },

    async shareMessCode() {
        if (!this.messCode) { this.toast('No mess code', 'error'); return; }
        const joinUrl = `https://mhasanbogura.github.io/messmanager/?join=${this.messCode}`;
        const _nm = this.messName || 'my mess';
        const text = `🏠 *You're Invited to Join Our Mess!*

Welcome to *${_nm}*! We'd love to have you join our mess and stay connected with everyone.

🔗 *Join via Website:*
${joinUrl}

📲 *Join via App:*
Download and install *Mess Manager*, then enter the Mess ID below.

🔑 *Mess ID:* ${this.messCode}

📥 *Download Mess Manager:*
https://u2l.ai/MessManager

*See you in ${_nm}! 🎉*`;
        if (window.Capacitor?.Plugins?.Share) {
            window.Capacitor.Plugins.Share.share({ title: 'Mess Manager', text }).catch(() => {});
        } else if (navigator.share) {
            await navigator.share({ title: 'Mess Manager', text });
        } else {
            navigator.clipboard?.writeText(text).then(() => this.toast('Copied!', 'success'));
        }
    },

    // The manager name and the month each shrink until they fit their own box,
    // so no value is cut off with "…". The same steps run for every value, on
    // both cards (Dashboard and Mess Management).
    _fitHeroText(attempt = 0) {
        const ids = ['dash-manager', 'dash-month', 'flat-manager-name', 'flat-month'];
        const shown = ids.map(id => document.getElementById(id)).filter(el => el && el.clientWidth > 0);
        if (!shown.length) {
            if (attempt < 60) requestAnimationFrame(() => this._fitHeroText(attempt + 1));
            return;
        }
        shown.forEach(el => {
            el.style.fontSize = '';
            let size = Math.floor(parseFloat(getComputedStyle(el).fontSize) || 16);
            el.style.fontSize = size + 'px';
            while (size > 9 && el.scrollWidth > el.clientWidth) {
                size -= 1;
                el.style.fontSize = size + 'px';
            }
        });
        if (!this._heroFitBound) {
            this._heroFitBound = true;
            window.addEventListener('resize', () => {
                clearTimeout(this._heroFitT);
                this._heroFitT = setTimeout(() => this._fitHeroText(), 150);
            });
        }
    },

    async loadDashboard() {
        if (!this.messId) return;
        this._watchTablePrefs();
        // The first load still shows the placeholders from index.html ("-",
        // ৳ 0, "No data") until the database answers. Mark the page while
        // that runs so CSS shimmers those figures instead of flashing them as
        // real numbers, and let the summary tables say the data is coming.
        // Later loads (pull-to-refresh, resume) keep what is already on screen.
        this._bootMark('dashStart');
        const dashPage = document.getElementById('page-dashboard');
        const dashFirstLoad = !this._dashLoaded;
        let dashFailed = false;
        if (dashFirstLoad) {
            if (dashPage) dashPage.classList.add('dash-loading');
            const loadingRows = this._currentLang === 'bn' ? 'লোড হচ্ছে…' : 'Loading…';
            const mealRows = document.getElementById('dash-member-rows');
            const utilRows = document.getElementById('dash-utility-rows');
            if (mealRows) mealRows.innerHTML = `<tr><td colspan="5" class="empty-state">${loadingRows}</td></tr>`;
            if (utilRows) utilRows.innerHTML = `<tr><td colspan="6" class="empty-state">${loadingRows}</td></tr>`;
        }
        try {
            const now = new Date();
            const sm = this.getSelMonth();
            const month = sm.key;
            const todayKey = this.dk(now);
            const daysInMonth = new Date(sm.year, sm.month + 1, 0).getDate();
            const monthEnd = month + '-' + String(daysInMonth).padStart(2, '0');

            const userName = this.currentUser?.displayName || 'User';

            // Gmail account photo (refreshed by refreshUserProfile on app open,
            // resume and pull-to-refresh) instead of a fixed sign-in snapshot.
            this._applyMyAvatar();

            const usernameEl = document.getElementById('dash-username');
            if (usernameEl) usernameEl.textContent = userName;

            const hour = now.getHours();
            const greetEl = document.getElementById('dash-greeting');
            if (greetEl) {
                if (hour < 12) greetEl.textContent = 'Good morning';
                else if (hour < 17) greetEl.textContent = 'Good afternoon';
                else greetEl.textContent = 'Good evening';
            }

            if (this._bannerInterval) clearInterval(this._bannerInterval);
            this._bannerInterval = setInterval(() => {
                const b1 = document.getElementById('banner-brand');
                const b2 = document.getElementById('banner-greeting');
                if (b1 && b2) {
                    b1.classList.toggle('active');
                    b2.classList.toggle('active');
                }
            }, 5000);

            document.getElementById('dash-mess-name').textContent = this.messName || 'My Mess';
            const dashCodeEl = document.getElementById('dash-mess-code');
            if (dashCodeEl) dashCodeEl.textContent = this.messCode || '------';
            this.loadElectricity();

            const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
            document.getElementById('dash-date').textContent = `Today is ${now.getDate()} ${months[now.getMonth()]}, ${now.getFullYear()} (${weekdays[now.getDay()]})`;

            const [members, todayMeals, noticesData, bzData, mlMData, depAll, monthManagers] = await Promise.all([
                this._dbGet(`messes/${this.messId}/members`, 'members'),
                this._dbGet(`messes/${this.messId}/meals/${todayKey}`, 'meals_today_' + todayKey),
                this._dbGet(`messes/${this.messId}/notices`, 'notices'),
                this._dbGet(`messes/${this.messId}/bazarItems`, 'bazarItems'),
                this._dbGet(`messes/${this.messId}/meals`, 'meals_month'),
                this._dbGet(`messes/${this.messId}/deposits`, 'deposits'),
                this._dbGet(`messes/${this.messId}/monthManagers`, 'monthManagers')
            ]);
            // Changes saved offline are not on the server yet: keep them in the
            // dashboard totals until the queue syncs.
            this._applyPending(`messes/${this.messId}/bazarItems`, bzData);
            this._applyPending(`messes/${this.messId}/deposits`, depAll);
            this._applyPending(`messes/${this.messId}/meals`, mlMData);
            this._applyPending(`messes/${this.messId}/notices`, noticesData);
            this._applyPending(`messes/${this.messId}/meals/${todayKey}`, todayMeals);

            const allMids = Object.keys(members).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
            const mids = allMids.filter(id => (members[id] || {}).status !== 'pending');
            const memberMids = mids.filter(id => id.startsWith('member_'));
            const uidToName = {};
            allMids.forEach(id => { const n = (members[id] || {}).name; if (n) uidToName[id] = n; });
            const resolveName = (id) => uidToName[id] || id;
            const currentNames = new Set(allMids.map(id => (members[id] || {}).name).filter(Boolean));
            const orphanNames = new Set();
            // The manager is kept month by month and saved in the database. A new
            // month has nobody yet, so it is picked for that month by an admin.
            const monthMgr = (monthManagers && monthManagers[month]) || null;
            this._monthManager = monthMgr;
            let managerName = this._currentLang === 'bn' ? 'সেট হয়নি' : 'Not set';
            if (monthMgr && (monthMgr.name || monthMgr.memberId)) managerName = monthMgr.name || resolveName(monthMgr.memberId);
            this._syncRenameAccess();
            const mgrEl = document.getElementById('dash-manager');
            mgrEl.textContent = managerName;
            const monEl = document.getElementById('dash-month');
            monEl.textContent = this.fmtMonth(this.getSelMonth().date);
            // Same size as the Mess Management card; a second pass catches a card
            // that was still laying out when the name was written.
            this._fitHeroText();
            setTimeout(() => this._fitHeroText(), 400);

            let bf = 0, ln = 0, dn = 0;
            Object.values(todayMeals).forEach(m => { bf += (m.breakfast || 0); ln += (m.lunch || 0); dn += (m.dinner || 0); });
            document.getElementById('dash-breakfast').textContent = bf;
            document.getElementById('dash-lunch').textContent = ln;
            document.getElementById('dash-dinner').textContent = dn;

            // Set after applyLanguage() at the end of this function: the element
            // has data-lang-key, so applyLanguage() would write the empty default
            // over the pinned notice.
            let noticePreview = '';
            if (noticesData && Object.keys(noticesData).length) {
                const entries = Object.entries(noticesData).sort((a, b) => ((a[1]?.createdAt || 0) - (b[1]?.createdAt || 0)));
                if (entries.length) { const v = entries[entries.length - 1][1]; noticePreview = v.body || v.title || ''; }
            }

            let bazTotal = 0;
            let specialExpenseTotal = 0;
            const specialCostByDate = {};
            const specialSplitByDate = {};
            const mealPaidBy = {};
            const utilPaidBy = {};
            Object.values(bzData).forEach(b => {
                if (!b.date || !b.date.startsWith(month)) return;
                const amt = parseFloat(b.cost) || 0;
                const cat = b.category || 'bazar';
                if (cat === 'bazar') {
                    bazTotal += amt;
                    if ((b.name || '').trim().toLowerCase() === 'special meal') {
                        // Special Meal cost is shared day-wise by that day's special counts
                        // (see specialCostByName below); it never moves the Meal Rate.
                        specialExpenseTotal += amt;
                        const dk = b.date;
                        specialCostByDate[dk] = (specialCostByDate[dk] || 0) + amt;
                        // Fallback only: a day with special cost but no special counts.
                        const spName = resolveName((b.splitWith || b.memberId || '').trim());
                        if (spName && spName !== 'Manager') {
                            specialSplitByDate[dk] = specialSplitByDate[dk] || {};
                            specialSplitByDate[dk][spName] = (specialSplitByDate[dk][spName] || 0) + amt;
                        }
                    }
                    const n = resolveName((b.memberId || '').trim());
                    if (n && n !== 'Manager') { mealPaidBy[n] = (mealPaidBy[n] || 0) + amt; if (!currentNames.has(n)) orphanNames.add(n); }
                } else if (cat === 'utility') {
                    const n = resolveName((b.memberId || '').trim());
                    if (n && n !== 'Manager') { utilPaidBy[n] = (utilPaidBy[n] || 0) + amt; if (!currentNames.has(n)) orphanNames.add(n); }
                }
            });

            const memberMeals = {};
            const memberSpecial = {};
            const specialByDate = {};
            let totalMeals = 0;
            let totalSpecial = 0;
            Object.entries(mlMData).forEach(([key, d]) => {
                if (key < month + '-01' || key > monthEnd) return;
                Object.entries(d || {}).forEach(([memberName, m]) => {
                    if (!currentNames.has(memberName)) { if (memberName !== 'Manager') orphanNames.add(memberName); }
                    const base = (m.breakfast || 0) + (m.lunch || 0) + (m.dinner || 0);
                    const sp = m.special || 0;
                    memberMeals[memberName] = (memberMeals[memberName] || 0) + base;
                    memberSpecial[memberName] = (memberSpecial[memberName] || 0) + sp;
                    if (sp) {
                        specialByDate[key] = specialByDate[key] || {};
                        specialByDate[key][memberName] = (specialByDate[key][memberName] || 0) + sp;
                    }
                    totalMeals += base;
                    totalSpecial += sp;
                });
            });
            const mealBazarTotal = bazTotal - specialExpenseTotal;
            const rate = totalMeals > 0 ? mealBazarTotal / totalMeals : 0;
            /* Special is charged day by day:
               (that day's special cost / that day's special meal counts) x member's counts that day. */
            const specialCostByName = {};
            Object.keys(specialCostByDate).forEach(dk => {
                const dayCost = specialCostByDate[dk] || 0;
                const counts = specialByDate[dk] || {};
                const dayMeals = Object.values(counts).reduce((a, v) => a + (v || 0), 0);
                if (dayMeals > 0) {
                    Object.entries(counts).forEach(([nm, c]) => {
                        specialCostByName[nm] = (specialCostByName[nm] || 0) + dayCost * (c || 0) / dayMeals;
                    });
                } else {
                    Object.entries(specialSplitByDate[dk] || {}).forEach(([nm, a]) => {
                        specialCostByName[nm] = (specialCostByName[nm] || 0) + a;
                    });
                }
            });
            const mealDepByName = {}; const utilDepByName = {}; let totalDep = 0; let totalMealDep = 0; let totalUtilDep = 0;
            Object.values(depAll).forEach(v => {
                if (!v || typeof v !== 'object') return;
                if (!v.date || !v.date.startsWith(month)) return;
                if (typeof v.amount === 'number' && v.memberId) {
                    totalDep += v.amount;
                    const resolvedId = resolveName(v.memberId);
                    if (resolvedId && resolvedId !== 'Manager' && !currentNames.has(resolvedId)) orphanNames.add(resolvedId);
                    const cat = v.category || 'meal';
                    if (cat === 'utility') {
                        utilDepByName[resolvedId] = (utilDepByName[resolvedId] || 0) + v.amount;
                        totalUtilDep += v.amount;
                    } else {
                        mealDepByName[resolvedId] = (mealDepByName[resolvedId] || 0) + v.amount;
                        totalMealDep += v.amount;
                    }
                }
            });
            const rawDepByName = { ...mealDepByName };
            Object.entries(mealPaidBy).forEach(([name, amt]) => {
                mealDepByName[name] = (mealDepByName[name] || 0) + amt;
                totalMealDep += amt;
            });
            Object.entries(utilPaidBy).forEach(([name, amt]) => {
                utilDepByName[name] = (utilDepByName[name] || 0) + amt;
                totalUtilDep += amt;
            });

            document.getElementById('dash-deposit').textContent = '৳ ' + this.fmtNum(totalMealDep);
            const finBal = totalMealDep - bazTotal;
            const balEl = document.getElementById('dash-balance');
            balEl.textContent = '৳ ' + this.fmtNum(finBal);
            balEl.className = finBal < 0 ? 'neg' : 'pos';
            document.getElementById('dash-rate').textContent = '৳ ' + rate.toFixed(2);

            let totalRent = 0, totalCook = 0, totalUtilCost = 0;
            Object.values(bzData).forEach(b => {
                if ((b.category || 'bazar') !== 'utility') return;
                if (!b.date || !b.date.startsWith(month)) return;
                const amt = parseFloat(b.cost) || 0;
                const nm = (b.name || '').normalize('NFC').toLowerCase();
                if (nm === 'rent' || nm === 'বাসা ভাড়া') totalRent += amt;
                else if (nm === 'cook' || nm === 'খালার বিল') totalCook += amt;
                else totalUtilCost += amt;
            });
            document.getElementById('dash-util-deposit').textContent = '৳ ' + this.fmtNum(totalUtilDep);
            const utilBal = totalUtilDep - totalRent - totalCook - totalUtilCost;
            const utilBalEl = document.getElementById('dash-util-balance');
            utilBalEl.textContent = '৳ ' + this.fmtNum(utilBal);
            utilBalEl.className = utilBal < 0 ? 'neg' : 'pos';

            const rowsEl = document.getElementById('dash-member-rows');
            const t1Names = memberMids.map(mid => members[mid]?.name || 'Unknown');
            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                if ((memberMeals[n] || 0) > 0 || (memberSpecial[n] || 0) > 0 || (mealDepByName[n] || 0) > 0 || (specialCostByName[n] || 0) > 0) t1Names.push(n);
            });
            const bd = arr => arr.map(v => this.fmtNum(v)).join('+');
            let html = '';
            let tTotMeals = 0, tTotSpecial = 0, tTotCost = 0, tTotDep = 0, tTotBal = 0;
            t1Names.forEach(name => {
                const meals = memberMeals[name] || 0;
                const special = memberSpecial[name] || 0;
                const total = meals + special;
                const mealCost = meals * rate;
                const specialCost = specialCostByName[name] || 0;
                const cost = mealCost + specialCost;
                const bazarPaid = mealPaidBy[name] || 0;
                const ownDep = rawDepByName[name] || 0;
                const dep = mealDepByName[name] || 0;
                const bal = dep - cost;
                tTotMeals += meals; tTotSpecial += special; tTotCost += cost; tTotDep += dep; tTotBal += bal;
                html += `<tr>
                    <td class="c-name">${this.esc(name)}</td>
                    <td><small class="msum-bd">${bd([meals, special])}</small><strong>${this.fmtNum(total)}</strong></td>
                    <td><small class="msum-bd">${bd([mealCost, specialCost])}</small><strong>৳${this.fmtNum(cost)}</strong></td>
                    <td><small class="msum-bd">${bd([bazarPaid, ownDep])}</small><strong>৳${this.fmtNum(dep)}</strong></td>
                    <td class="msum-bal ${bal < 0 ? 'neg' : 'pos'}"><strong>৳${this.fmtNum(bal)}</strong></td>
                </tr>`;
            });
            if (t1Names.length) html += `<tr class="adash-total">
                    <td class="c-name" data-lang-key="dash_table_total">Total</td>
                    <td><small class="msum-bd">${bd([tTotMeals, tTotSpecial])}</small><strong>${this.fmtNum(tTotMeals + tTotSpecial)}</strong></td>
                    <td><strong>৳${this.fmtNum(tTotCost)}</strong></td>
                    <td><strong>৳${this.fmtNum(tTotDep)}</strong></td>
                    <td class="msum-bal ${tTotBal < 0 ? 'neg' : 'pos'}"><strong>৳${this.fmtNum(tTotBal)}</strong></td>
                </tr>`;
            rowsEl.innerHTML = html || '<tr><td colspan="5" class="empty-state">No data</td></tr>';
            this._applyMealSummaryPrefs();

            const utilRows = document.getElementById('dash-utility-rows');
            const utilByName = {};
            const rentByName = {};
            const cookByName = {};
            Object.values(bzData).forEach(b => {
                const amt = parseFloat(b.cost) || 0;
                if (!amt) return;
                if (!b.date || !b.date.startsWith(month)) return;
                if (b.category === 'utility') {
                    const n = resolveName((b.splitWith || b.memberId || '').trim());
                    if (!n) return;
                    if (n !== 'Manager' && !currentNames.has(n)) orphanNames.add(n);
                    const nm = (b.name || '').normalize('NFC').toLowerCase();
                    if (nm === 'rent' || nm === 'বাসা ভাড়া') {
                        rentByName[n] = (rentByName[n] || 0) + amt;
                    } else if (nm === 'cook' || nm === 'খালার বিল') {
                        cookByName[n] = (cookByName[n] || 0) + amt;
                    } else {
                        utilByName[n] = (utilByName[n] || 0) + amt;
                    }
                }
            });
            let utilHtml = '';
            let tURent = 0, tUCook = 0, tUUtil = 0, tUDep = 0, tUBal = 0;
            const t2Names = memberMids.map(mid => members[mid]?.name || 'Unknown');
            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                if ((rentByName[n] || 0) > 0 || (cookByName[n] || 0) > 0 || (utilByName[n] || 0) > 0 || (utilDepByName[n] || 0) > 0) t2Names.push(n);
            });
            t2Names.forEach(name => {
                const rent = rentByName[name] || 0;
                const cook = cookByName[name] || 0;
                const util = utilByName[name] || 0;
                const dep = utilDepByName[name] || 0;
                const bal = dep - rent - cook - util;
                tURent += rent; tUCook += cook; tUUtil += util; tUDep += dep; tUBal += bal;
                utilHtml += `<tr>
                    <td class="c-name">${this.esc(name)}</td>
                    <td><strong>৳${this.fmtNum(rent)}</strong></td>
                    <td><strong>৳${this.fmtNum(cook)}</strong></td>
                    <td><strong>৳${this.fmtNum(util)}</strong></td>
                    <td><strong>৳${this.fmtNum(dep)}</strong></td>
                    <td class="${bal < 0 ? 'neg' : 'pos'}"><strong>৳${this.fmtNum(bal)}</strong></td>
                </tr>`;
            });
            if (t2Names.length) utilHtml += `<tr class="adash-total">
                    <td class="c-name" data-lang-key="dash_table_total">Total</td>
                    <td><strong>৳${this.fmtNum(tURent)}</strong></td>
                    <td><strong>৳${this.fmtNum(tUCook)}</strong></td>
                    <td><strong>৳${this.fmtNum(tUUtil)}</strong></td>
                    <td><strong>৳${this.fmtNum(tUDep)}</strong></td>
                    <td class="${tUBal < 0 ? 'neg' : 'pos'}"><strong>৳${this.fmtNum(tUBal)}</strong></td>
                </tr>`;
            utilRows.innerHTML = utilHtml || '<tr><td colspan="6" class="empty-state">No data</td></tr>';
            this._applyUtilityPrefs();
            this.applyLanguage();
            if (noticePreview) document.getElementById('dash-notice-preview').textContent = noticePreview;
            this.loadJoinRequests(members);
            this._hideSplash();
        } catch (e) { dashFailed = true; console.error('loadDashboard error:', e); this._hideSplash(); }
        finally {
            this._bootMark('dashEnd');
            if (dashFirstLoad) {
                if (dashPage) dashPage.classList.remove('dash-loading');
                // Only a load that reached the end counts, so a failed one keeps
                // the placeholder state for the next open.
                if (!dashFailed) this._dashLoaded = true;
            }
        }
    },

    async loadJoinRequests(members) {
        const div = document.getElementById('dash-join-requests');
        if (!div) return;
        const canManage = this.userRole === 'admin' || this.canDo('manage');
        const iAmAdmin = this.userRole === 'admin';
        const pending = Object.entries(members).filter(([, m]) => m && m.status === 'pending');
        if (!canManage && !iAmAdmin) { div.innerHTML = ''; return; }
        const colors = ['#E53935','#1565C0','#2E7D32','#FF9800','#7B1FA2','#00838F'];
        let html = '';
        if (canManage) {
            pending.forEach(([id, m], i) => {
                const initial = ((m.name || '?')[0] || '?').toUpperCase();
                const color = colors[i % colors.length];
                const email = m.email || '';
                html += `<div class="adash-join-card">
                    <div class="adash-join-left">
                        <div class="adash-join-avatar" style="background:${color}">${initial}</div>
                        <div class="adash-join-info">
                            <strong>${this.esc(m.name || 'Unknown')}</strong>
                            <small>${this.esc(email)}</small>
                        </div>
                    </div>
                    <div class="adash-join-actions">
                        <button class="adash-join-btn adash-join-delete" onclick="App.rejectJoin('${id}')"><span class="material-icons-round">close</span></button>
                        <button class="adash-join-btn adash-join-confirm" onclick="App.confirmJoin('${id}')"><span class="material-icons-round">check</span></button>
                    </div>
                </div>`;
            });
        }
        if (this.userRole === 'admin') {
            let reqs = {};
            try { const rSnap = await db.ref(`messes/${this.messId}/managerRequests`).once('value'); reqs = rSnap.val() || {}; } catch (e) {}
            Object.entries(reqs).forEach(([id, r]) => {
                const name = (r && r.name) || 'Member';
                const initial = ((name)[0] || '?').toUpperCase();
                html += `<div class="adash-join-card">
                    <div class="adash-join-left">
                        <div class="adash-join-avatar" style="background:#FF9800">${initial}</div>
                        <div class="adash-join-info">
                            <strong>${this.esc(name)}</strong>
                            <small>Requested you to step down as manager</small>
                        </div>
                    </div>
                    <div class="adash-join-actions">
                        <button class="adash-join-btn adash-join-delete" onclick="App.resolveStepDownRequest('${id}', false)"><span class="material-icons-round">close</span></button>
                        <button class="adash-join-btn adash-join-confirm" onclick="App.resolveStepDownRequest('${id}', true)"><span class="material-icons-round">check</span></button>
                    </div>
                </div>`;
            });
        }
        div.innerHTML = html;
    },

    async confirmJoin(uid) {
        if (!this.messId) return;
        if (!this.checkPerm('manage')) return;
        try {
            const mSnap = await db.ref(`messes/${this.messId}/members/${uid}`).once('value');
            const m = mSnap.val() || {};
            const updates = {};
            updates[`messes/${this.messId}/members/${uid}/status`] = 'active';
                updates[`messes/${this.messId}/permissions/${uid}`] = { bazarEntry: true, mealEntry: false, mealEdit: false, moneyManage: false, togglePerms: false, manage: false, elecManage: false };
            await db.ref().update(updates);
            // Give the member their mess index so they land straight in the app.
            // Best effort: older/stricter rules may block an admin from writing
            // another user's index, so approval must not fail because of it.
            try {
                await db.ref(`users/${uid}/messes/${this.messId}`).set({ role: 'member', joinedAt: m.joinedAt || Date.now() });
            } catch (e) { /* member can still re-join with the mess code */ }
            this.toast(`${m.name || 'Member'} approved!`, 'success');
            this.loadDashboard();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    async rejectJoin(uid) {
        if (!this.messId) return;
        if (!this.checkPerm('manage')) return;
        try {
            const mSnap = await db.ref(`messes/${this.messId}/members/${uid}`).once('value');
            const m = mSnap.val() || {};
            if (!confirm(`Reject ${m.name || 'this member'}?`)) return;
            const updates = {};
            updates[`messes/${this.messId}/members/${uid}`] = null;
            await db.ref().update(updates);
            try { await db.ref(`users/${uid}/messes/${this.messId}`).remove(); } catch (e) { /* best effort */ }
            this.toast('Request rejected', 'success');
            this.loadDashboard();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    goToPeopleTab() {
        this.navigate('members');
        setTimeout(() => this.switchFlatTab('peoples'), 100);
    },

    _ensureUnitMenuCloser() {
        if (this._bzUnitOutsideBound) return;
        this._bzUnitOutsideBound = true;
        const closeMenus = (e) => {
            // A long month list scrolls inside its own popup: that scroll is
            // not a reason to close the popup (only the page scrolling is).
            if (e && e.target && e.target.closest && e.target.closest('.bz-unit-menu')) return;
            document.querySelectorAll('.bz-unit-menu').forEach(m => m.style.display = 'none');
        };
        document.addEventListener('click', (e) => {
            if (Date.now() - (App._monthMenuOpenedAt || 0) < 500) return;
            if (!e.target || !e.target.closest || !e.target.closest('.bz-unit-picker')) {
                const mm = document.getElementById('month-menu');
                if (mm && e.target.closest && e.target.closest('#month-menu')) return;
                closeMenus();
            }
        });
        document.addEventListener('scroll', closeMenus, true);
        window.addEventListener('resize', closeMenus);
    },

    toggleMonthMenu(el) {
        let menu = document.getElementById('month-menu');
        if (!menu) {
            menu = document.createElement('div');
            menu.className = 'bz-unit-menu';
            menu.id = 'month-menu';
            menu.style.display = 'none';
            document.body.appendChild(menu);
        }
        const isOpen = menu.style.display !== 'none';
        document.querySelectorAll('.bz-unit-menu').forEach(m => m.style.display = 'none');
        if (!isOpen) {
            const sm = this.getSelMonth();
            const now = new Date();
            let opts = '';
            for (let i = 0; i < 12; i++) {
                const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
                const val = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
                const label = `${d.toLocaleString('en-US', { month: 'long' })} ${d.getFullYear()}`;
                const active = (d.getFullYear() === sm.year && d.getMonth() === sm.month) ? ' active' : '';
                opts += `<button type="button" class="bz-unit-opt${active}" onclick="App.pickMonth('${val}')">${label}</button>`;
            }
            menu.innerHTML = opts;
            menu.style.display = 'flex';
            menu.scrollTop = 0;
            menu.style.position = 'fixed';
            menu.style.right = 'auto';
            menu.style.bottom = 'auto';
            menu.style.zIndex = '500';
            // Clear a clamp left by the previous open before measuring.
            menu.style.maxHeight = 'none';
            menu.style.overflowY = 'visible';
            const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 100, bottom: 140, right: 200 };
            const menuW = menu.offsetWidth || 200;
            const menuH = menu.offsetHeight || 200;
            const edge = 8, gap = 4;
            // Stop the list above the bottom nav as well as above the screen
            // edge, so the last months are not hidden behind the nav bar.
            const nav = document.querySelector('.bottom-nav');
            const navTop = nav && getComputedStyle(nav).display !== 'none' && nav.offsetHeight
                ? nav.getBoundingClientRect().top
                : window.innerHeight;
            const viewBottom = Math.min(window.innerHeight, navTop);
            const spaceBelow = viewBottom - r.bottom - gap - edge;
            const spaceAbove = r.top - gap - edge;
            // Twelve months are taller than a phone screen: open on the roomier
            // side and scroll inside the menu instead of running off the screen.
            const openUp = spaceBelow < menuH && spaceAbove > spaceBelow;
            const avail = Math.max(160, openUp ? spaceAbove : spaceBelow);
            const shownH = Math.min(menuH, avail);
            if (shownH < menuH) {
                menu.style.maxHeight = shownH + 'px';
                menu.style.overflowY = 'auto';
                menu.style.overscrollBehavior = 'contain';
            }
            menu.style.top = (openUp ? Math.max(edge, r.top - gap - shownH) : (r.bottom + gap)) + 'px';
            menu.style.left = Math.max(edge, Math.min(r.right - menuW, window.innerWidth - menuW - edge)) + 'px';
            // Twelve months do not fit on a phone: open the list at the
            // selected month instead of always at the newest one.
            const act = menu.querySelector('.bz-unit-opt.active');
            if (act && menu.scrollHeight > menu.clientHeight + 1) {
                const mt = menu.getBoundingClientRect().top;
                const at = act.getBoundingClientRect().top - mt + menu.scrollTop;
                const max = menu.scrollHeight - menu.clientHeight;
                menu.scrollTop = Math.max(0, Math.min(at - (menu.clientHeight - act.offsetHeight) / 2, max));
            }
            if (!menu._mmSbWired) {
                menu._mmSbWired = true;
                ['scroll', 'touchmove', 'wheel'].forEach(ev =>
                    menu.addEventListener(ev, () => this._updateMonthScrollbar(), { passive: true }));
                // Every close path just hides the menu; the rail follows it.
                new MutationObserver(() => this._updateMonthScrollbar())
                    .observe(menu, { attributes: true, attributeFilter: ['style'] });
            }
            this._updateMonthScrollbar();
            App._monthMenuOpenedAt = Date.now();
        }
        this._ensureUnitMenuCloser();
    },

    _monthScrollbar() {
        let bar = document.getElementById('month-scrollbar');
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'month-scrollbar';
            bar.innerHTML = '<div class="mm-sb-thumb"></div>';
            document.body.appendChild(bar);
        }
        return bar;
    },

    // A slim always-visible rail + thumb beside the month list: a plain
    // overlay scrollbar only appears while swiping, so the half of the list
    // below the fold looked like the end of it.
    _updateMonthScrollbar() {
        const menu = document.getElementById('month-menu');
        const bar = this._monthScrollbar();
        if (!menu || menu.style.display === 'none') { bar.style.display = 'none'; return; }
        const sh = menu.scrollHeight, ch = menu.clientHeight;
        if (sh <= ch + 1) { bar.style.display = 'none'; return; }
        const r = menu.getBoundingClientRect();
        const trackH = Math.max(24, r.height - 16);
        const thumbH = Math.max(26, Math.round(trackH * ch / sh));
        const maxScroll = sh - ch;
        const travel = Math.max(0, trackH - thumbH);
        bar.style.display = 'block';
        bar.style.top = (r.top + 8) + 'px';
        bar.style.left = (r.right - 7) + 'px';
        bar.style.height = trackH + 'px';
        const thumb = bar.firstElementChild;
        thumb.style.height = thumbH + 'px';
        thumb.style.transform = `translateY(${maxScroll > 0 ? (travel * menu.scrollTop / maxScroll) : 0}px)`;
    },

    pickMonth(val) {
        const [y, m] = val.split('-').map(Number);
        this._selYear = y;
        this._selMonth = m - 1;
        this._saveSelMonth();
        document.querySelectorAll('.bz-unit-menu').forEach(mm => mm.style.display = 'none');
        const page = this.currentPage;
        if (page === 'dashboard') this.loadDashboard();
        else this.navigate(page);
    },

    // The dashboard's own branches are small and read on every open: keep them
    // synced so the on-disk copy is current and the first screen needs no
    // network round trip. Meal/expense data is deliberately left out.
    _warmHotCache() {
        if (!this.messId || typeof db === 'undefined' || !db) return;
        ['settings', 'members', 'monthManagers', 'notices'].forEach(k => {
            try { db.ref(`messes/${this.messId}/${k}`).keepSynced(true); } catch (e) {}
        });
    },

    // Manager for the selected month, saved under the mess so every member sees
    // the same person and the choice stays when the month comes back.
    async openMonthManagerPicker() {
        if (!this.messId) return;
        const lang = this._currentLang;
        if (!this._permsLoaded) { try { await this.loadMyPerms(); } catch (e) {} }
        const sm = this.getSelMonth();
        const current = this._monthManager || null;
        // A month with nobody can be claimed or handed to anyone by any member;
        // once it has a manager only that manager or a mess admin can change it.
        const canPick = this.userRole === 'admin' || !current || current.memberId === this.myKey();
        if (!canPick) {
            this.toast(lang === 'bn' ? 'শুধু ম্যানেজার এটি বদলাতে পারেন' : 'Only the manager can change this', 'error', 'toast-perm');
            return;
        }
        const monthLabel = this.fmtMonth(sm.date);
        let members = {};
        try { members = (await this._dbGet(`messes/${this.messId}/members`, 'members')) || {}; } catch (e) { members = {}; }
        if (!Object.keys(members).length) members = this._cacheGet('members') || {};
        // Only people who use the app can hold the manager seat: the name-only
        // member_ rows are meal-list entries the manager typed in, with no
        // account to sign in to. Collapse leftover rows that share an e-mail the
        // same way the Peoples list does, so one person appears once.
        const rawIds = Object.keys(members).filter(id => !id.startsWith('member_') && (members[id] || {}).status !== 'pending');
        const rank = id => (((members[id] || {}).role === 'admin') ? 2 : 0) + (id === this._emailKey((members[id] || {}).email) ? 1 : 0);
        const byEmail = new Map();
        const noEmail = [];
        rawIds.forEach(id => {
            const k = this._emailKey((members[id] || {}).email);
            if (!k) { noEmail.push(id); return; }
            const cur = byEmail.get(k);
            if (!cur || rank(id) > rank(cur)) byEmail.set(k, id);
        });
        const ids = Array.from(byEmail.values()).concat(noEmail);
        // A manager picked before this change may have been a name-only row; keep
        // the holder in the list so it never hides who runs the month, but not
        // when that person's account row is already there under the same name.
        if (current && current.memberId && !ids.includes(current.memberId) && members[current.memberId]) {
            const holderName = String((members[current.memberId] || {}).name || '').trim().toLowerCase();
            const sameName = id => String((members[id] || {}).name || '').trim().toLowerCase() === holderName;
            if (!holderName || !ids.some(sameName)) ids.push(current.memberId);
        }
        ids.sort((a, b) => ((members[a] || {}).name || '').localeCompare((members[b] || {}).name || ''));
        document.getElementById('modal-title').textContent = lang === 'bn' ? `${monthLabel} মাসের ম্যানেজার` : `Manager for ${monthLabel}`;
        const body = document.getElementById('modal-body');
        const hint = current ? '' : `<div class="mm-pick-hint">${lang === 'bn' ? 'এই মাসের জন্য এখনো কেউ নির্বাচিত হয়নি' : 'No manager picked for this month yet'}</div>`;
        const listHtml = ids.length
            ? `<div class="mm-pick-list">${ids.map(id => {
                const name = this.esc((members[id] || {}).name || 'Member');
                // Same person, maybe stored under the old name-only row: still
                // show them as this month's manager.
                const onName = id => String((members[id] || {}).name || '').trim().toLowerCase();
                const on = !!(current && (current.memberId === id || (current.name && String(current.name).trim().toLowerCase() === onName(id))));
                return `<button type="button" class="mm-pick-row${on ? ' active' : ''}" onclick='App.setMonthManager(${JSON.stringify(id)})'><span class="material-icons-round">person</span><span class="mm-pick-name">${name}</span>${on ? '<span class="material-icons-round mm-pick-check">check</span>' : ''}</button>`;
            }).join('')}</div>`
            : `<div class="mm-pick-hint">${lang === 'bn' ? 'এখনো কেউ অ্যাপে জয়েন করেনি' : 'No one has joined the app yet'}</div>`;
        body.innerHTML = hint + listHtml;
        // No Cancel button: the picker closes on a pick, a tap outside or the
        // phone's back button, so the footer stays empty and hidden.
        document.getElementById('modal-footer').innerHTML = '';
        this.openModal();
        document.getElementById('modal').classList.add('mm-pick-modal');
    },

    async setMonthManager(memberId) {
        if (!this.messId) return;
        const lang = this._currentLang;
        if (!this._permsLoaded) { try { await this.loadMyPerms(); } catch (e) {} }
        // Same rule as the picker: the empty-month case is open to everyone, a
        // month that already has a manager is theirs or an admin's to change.
        const mine = !!(this._monthManager && this._monthManager.memberId === this.myKey());
        if (this.userRole !== 'admin' && this._monthManager && !mine) { this.closeModal(); return; }
        // The picker only lists people with an account; a stale list (or an old
        // name-only row) must not be able to seat someone who never joined.
        if (memberId && String(memberId).startsWith('member_')) { this.closeModal(); return; }
        const sm = this.getSelMonth();
        const path = `messes/${this.messId}/monthManagers/${sm.key}`;
        try {
            if (!memberId) {
                await db.ref(path).remove();
                this._monthManager = null;
                const cached = this._cacheGet('monthManagers') || {};
                delete cached[sm.key];
                this._cacheSet('monthManagers', cached);
            } else {
                let members = {};
                try { members = (await this._dbGet(`messes/${this.messId}/members`, 'members')) || {}; } catch (e) { members = {}; }
                const row = { memberId, name: (members[memberId] || {}).name || 'Member', month: sm.key, updatedAt: Date.now(), updatedBy: this.currentUser?.displayName || '' };
                await db.ref(path).set(row);
                this._monthManager = row;
                const cached = this._cacheGet('monthManagers') || {};
                cached[sm.key] = row;
                this._cacheSet('monthManagers', cached);
            }
            this._setManagerRights(memberId || null, sm.key);
            this.closeModal();
            this.toast(lang === 'bn' ? 'এই মাসের ম্যানেজার সেভ হয়েছে' : 'Manager saved for this month', 'success');
            this.loadDashboard();
            if (this.currentPage === 'members') this.loadFlat();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },

    goToAddMeal(type) {
        const now = new Date();
        this._aamDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        this._aamEditName = null;
        this._aamEditType = null;
        this.navigate('addmeal');
    },

    async loadMeals() {
        if (!this.messId) return;
        this._watchTablePrefs();
        const sm = this.getSelMonth();
        const month = sm.key;
        const daysInMonth = new Date(sm.year, sm.month + 1, 0).getDate();
        const monthLabel = `${sm.date.toLocaleString('en-US',{month:'long'})} ${sm.year}`;
        document.getElementById('ameal-month').textContent = monthLabel;
        const loader = document.getElementById('ameal-loader');
        const scroll = document.getElementById('ameal-grid-scroll');
        const box = document.getElementById('ameal-grid-box');
        loader.style.display = 'flex';
        scroll.style.display = 'none';
        if (box) box.style.display = 'none';
        try {
            const members = await this._dbGet(`messes/${this.messId}/members`, 'members');
            const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
            const allMeals = this._applyPending(`messes/${this.messId}/meals`, await this._dbGet(`messes/${this.messId}/meals`, 'meals_month'));
            const memberData = {};
            const orphanData = {};
            const nameToMid = {};
            mids.forEach(mid => {
                const m = members[mid] || {};
                const name = m.name || 'Unknown';
                memberData[mid] = { name, breakfast: new Array(daysInMonth).fill(0), lunch: new Array(daysInMonth).fill(0), dinner: new Array(daysInMonth).fill(0), special: new Array(daysInMonth).fill(0), breakfastTotal: 0, lunchTotal: 0, dinnerTotal: 0, specialTotal: 0 };
                nameToMid[name] = mid;
            });
            Object.entries(allMeals).forEach(([dateKey, dayMeals]) => {
                if (!dateKey.startsWith(month)) return;
                const day = parseInt(dateKey.slice(8, 10), 10) - 1;
                if (day < 0 || day >= daysInMonth) return;
                Object.entries(dayMeals || {}).forEach(([memberName, m]) => {
                    if (memberName === 'Manager') return;
                    const mid = nameToMid[memberName];
                    let md = mid ? memberData[mid] : null;
                    if (!md) {
                        if (!orphanData[memberName]) orphanData[memberName] = { name: memberName, readonly: true, breakfast: new Array(daysInMonth).fill(0), lunch: new Array(daysInMonth).fill(0), dinner: new Array(daysInMonth).fill(0), special: new Array(daysInMonth).fill(0), breakfastTotal: 0, lunchTotal: 0, dinnerTotal: 0, specialTotal: 0 };
                        md = orphanData[memberName];
                    }
                    const bf = m.breakfast || 0;
                    const lunch = m.lunch || 0;
                    const dinner = m.dinner || 0;
                    const sp = m.special || 0;
                    md.breakfast[day] += bf;
                    md.lunch[day] += lunch;
                    md.dinner[day] += dinner;
                    md.breakfastTotal += bf;
                    md.lunchTotal += lunch;
                    md.dinnerTotal += dinner;
                    md.special[day] += sp;
                    md.specialTotal += sp;
                });
            });
            if (!mids.length && !Object.keys(orphanData).length) { loader.innerHTML = '<p class="empty-state">No members</p>'; return; }
            const today = new Date().getDate();
            const viewHide = this._mealViewHide();
            const showBf = !viewHide.breakfast;
            const showLc = !viewHide.lunch;
            const showDn = !viewHide.dinner;
            const showSp = !viewHide.special;
            const canView = this._mealViewAllowed();
            let html = '<thead><tr><th class="am-col-view" colspan="2"><span class="ameal-row-label ameal-row-view" style="justify-content:center;color:var(--text)' + (canView ? ';cursor:pointer' : ';cursor:default;opacity:.5') + '"' + (canView ? ' onclick="App.showMealViewPopup()"' : ' title="Only the manager or a user with Manage Permissions can change this"') + '><span class="material-icons-round" style="font-size:14px">tune</span> View</span></th>';
                    for (let d = 1; d <= daysInMonth; d++) html += `<th${d===today?' data-today="1" style="background:#c8ddf0;color:#000"':''}>${d}</th>`;
            html += '</tr></thead><tbody>';
            const colors = ['#0b3d91','#0d4fb5','#1565C0','#08306b','#3b7bdd','#1976D2'];
            const mealTypes = [];
            if (showBf) mealTypes.push('breakfast');
            if (showLc) mealTypes.push('lunch');
            if (showDn) mealTypes.push('dinner');
            // Special is a meal of its own, so it gets a row under Dinner instead of x+y in a cell.
            if (showSp) mealTypes.push('special');
            const visibleRows = mealTypes.length;
            const gridRows = mids.map(mid => memberData[mid]).concat(Object.values(orphanData).sort((a, b) => a.name.localeCompare(b.name)));
            gridRows.forEach((md, idx) => {
                const bg = colors[idx % colors.length];
                const readonly = !!md.readonly;
                const total = md.breakfastTotal + md.lunchTotal + md.dinnerTotal + md.specialTotal;
                const mealColors = { breakfast: { bg: '#fff8e1', color: '#e65100', icon: '☕', label: 'Breakfast' }, lunch: { bg: '#e8f5e9', color: '#2E7D32', icon: '🍔', label: 'Lunch' }, dinner: { bg: '#e3f2fd', color: '#1565C0', icon: '🍽', label: 'Dinner' }, special: { bg: '#f3e5f5', color: '#6a1b9a', icon: '⭐', label: 'Special' } };
                const classes = { breakfast: 'ameal-row-bf', lunch: 'ameal-row-lc', dinner: 'ameal-row-dn', special: 'ameal-row-sp' };
                mealTypes.forEach((type, ri) => {
                    const mc = mealColors[type];
                    const isFirst = ri === 0;
                    html += `<tr class="${classes[type]}${ri === visibleRows - 1 ? ' am-group-end' : ''}">`;
                    if (isFirst) html += `<td rowspan="${visibleRows}" class="am-col-name" style="background:${bg}${readonly ? ';opacity:.72' : ''}"><div class="ameal-mname">${this.esc(md.name)}</div><div class="ameal-mtotal">(${total})</div></td>`;
                    html += `<td class="am-col-type" style="background:${mc.bg}"><div class="ameal-row-label"><span class="ameal-row-icon">${mc.icon}</span><span class="ameal-row-count" style="color:${mc.color}${md[type+'Total']===0?';color:#ccc':''}">${md[type+'Total']}</span><span class="ameal-row-name">${mc.label}</span></div></td>`;
                    for (let d = 0; d < daysInMonth; d++) {
                        const v = md[type][d];
                        const cls = d + 1 === today ? ' class="ame-day-today"' : '';
                        const dateKey = `${month}-${String(d + 1).padStart(2, '0')}`;
                        const click = (v && !readonly) ? ` onclick="App.mealCellClick(event,${JSON.stringify(md.name).replace(/"/g,'&quot;')},'${dateKey}','${type}',${v},0)"` : '';
                        const vStyle = v ? (readonly ? 'font-weight:600;cursor:default;color:#9aa0a6' : 'font-weight:600;cursor:pointer') : '';
                        html += `<td${cls}${click} style="${vStyle}">${v || ''}</td>`;
                    }
                    html += '</tr>';
                });
            });
            html += '</tbody>';
            const table = document.getElementById('ameal-table');
            table.innerHTML = html;
            loader.style.display = 'none';
            if (box) box.style.display = 'block';
            scroll.style.display = 'block';
            this._fitMealTypeCol(table);
            if (document.fonts && document.fonts.ready) {
                document.fonts.ready.then(() => { if (table.isConnected) this._fitMealTypeCol(table); });
            }
            if (!this._mealGridResizeBound) {
                this._mealGridResizeBound = true;
                window.addEventListener('resize', () => {
                    const t = document.getElementById('ameal-table');
                    if (t && t.isConnected && t.offsetParent) this._fitMealTypeCol(t);
                });
            }
            if (!this._mealGridScrollBound) {
                this._mealGridScrollBound = true;
                scroll.addEventListener('scroll', () => this._syncMealScrollThumb(), { passive: true });
                const thumb = document.getElementById('ameal-grid-sb-thumb');
                if (thumb) {
                    const drag = e => {
                        const sc = document.getElementById('ameal-grid-scroll');
                        if (!sc || !sc.scrollWidth || sc.scrollWidth <= sc.clientWidth) return;
                        const maxScroll = sc.scrollWidth - sc.clientWidth;
                        const travel = sc.clientWidth - thumb.offsetWidth;
                        if (travel <= 0) return;
                        if (e.type === 'pointerdown') {
                            thumb._dragStartX = e.clientX;
                            thumb._dragStartScroll = sc.scrollLeft;
                            thumb.setPointerCapture?.(e.pointerId);
                            e.preventDefault();
                            return;
                        }
                        const dx = e.clientX - thumb._dragStartX;
                        sc.scrollLeft = Math.max(0, Math.min(maxScroll, thumb._dragStartScroll + (dx / travel) * maxScroll));
                        this._syncMealScrollThumb();
                    };
                    thumb.addEventListener('pointerdown', drag);
                    thumb.addEventListener('pointermove', e => {
                        if (thumb._dragStartX == null) return;
                        drag(e);
                    });
                    const endDrag = () => { thumb._dragStartX = null; };
                    thumb.addEventListener('pointerup', endDrag);
                    thumb.addEventListener('pointercancel', endDrag);
                }
            }
            const todayTh = scroll.querySelector('th[data-today]');
            if (todayTh) { requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    // The View header spans both sticky columns, so its width is
                    // the full left offset that the day cells scroll under.
                    const stickyTotal = scroll.querySelector('th.am-col-view')?.offsetWidth || 220;
                    const viewWidth = scroll.clientWidth - stickyTotal;
                    const cellCenter = todayTh.offsetLeft + todayTh.offsetWidth / 2 - stickyTotal;
                    scroll.scrollLeft = Math.max(0, cellCenter - viewWidth / 2);
                    this._syncMealGridFrame(table);
                });
            }); }
        } catch (e) { console.error('loadMeals error:', e); loader.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    // Fit the Name column to the widest member name, the meal-type column to
    // the widest label that is actually visible, and the View header to both.
    // The Type column sticks right after the Name column, so its left offset
    // must be the real Name width: then the View cell, the Name column and the
    // Type column stay the same width when the day grid is scrolled.
    // 53px = icon 15 + count 20 + grid gaps 8 + cell padding 8 + bold right divider 2.
    // 16px = Name cell padding 12 + bold right divider 2 + 2px slack.
    _fitMealTypeCol(table) {
        if (!table) return;
        const cells = table.querySelectorAll('tbody td.am-col-type');
        if (!cells.length) return;
        const range = document.createRange();
        const measure = el => { range.selectNodeContents(el); return range.getBoundingClientRect().width; };
        let widest = 0;
        cells.forEach(td => {
            const name = td.querySelector('.ameal-row-name');
            if (name) widest = Math.max(widest, measure(name));
        });
        if (!widest) { if (range.detach) range.detach(); return; }
        let widestName = 0;
        table.querySelectorAll('tbody td.am-col-name .ameal-mname, tbody td.am-col-name .ameal-mtotal').forEach(el => {
            widestName = Math.max(widestName, measure(el));
        });
        if (range.detach) range.detach();
        const typeW = Math.ceil(widest + 53);
        const nameW = Math.max(52, Math.ceil(widestName + 16));
        const viewW = nameW + typeW;
        // Day cells stay 32px while the grid scrolls. On a wide screen with room
        // to spare they share the free width, so the table still fills the card.
        const days = table.querySelectorAll('thead th:not(.am-col-view)').length;
        const scroller = document.getElementById('ameal-grid-scroll');
        const avail = scroller ? scroller.clientWidth : 0;
        let dayW = 32;
        if (days && avail > viewW + days * 32) dayW = Math.floor((avail - viewW) / days);
        table.style.setProperty('--am-name-w', nameW + 'px');
        table.style.setProperty('--am-type-w', typeW + 'px');
        table.style.setProperty('--am-view-w', viewW + 'px');
        table.style.setProperty('--am-day-w', dayW + 'px');
        if (days) table.style.width = (viewW + days * dayW) + 'px';
        this._syncMealGridFrame(table);
    },

    // On phones the scrollbar is an overlay, so mark the box to reserve a slim
    // strip under the table (see .is-overlay in style.css) and keep the custom
    // scrollbar thumb in step with the table's width / scroll position.
    _syncMealGridFrame(table) {
        const box = document.getElementById('ameal-grid-box');
        const scroll = document.getElementById('ameal-grid-scroll');
        if (!box || !scroll) return;
        if (this._overlaySb === undefined) {
            const probe = document.createElement('div');
            probe.style.cssText = 'position:absolute;top:-9999px;left:0;width:100px;height:100px;overflow:scroll;';
            document.body.appendChild(probe);
            this._overlaySb = probe.offsetHeight - probe.clientHeight <= 0;
            probe.remove();
        }
        box.classList.toggle('is-overlay', this._overlaySb);
        box.classList.toggle('has-hscroll', scroll.scrollWidth > scroll.clientWidth + 1);
        this._syncMealScrollThumb();
    },

    // Keep the always-visible phone scrollbar thumb in step with the table's
    // horizontal scroll position and with the visible share of the table.
    _syncMealScrollThumb() {
        const box = document.getElementById('ameal-grid-box');
        const scroll = document.getElementById('ameal-grid-scroll');
        const thumb = document.getElementById('ameal-grid-sb-thumb');
        if (!box || !scroll || !thumb) return;
        if (!box.classList.contains('is-overlay') || !box.classList.contains('has-hscroll')) return;
        const track = scroll.clientWidth;
        const maxScroll = scroll.scrollWidth - scroll.clientWidth;
        if (track <= 0 || maxScroll <= 1) return;
        const width = Math.max(24, Math.min(track, Math.round(track * track / scroll.scrollWidth)));
        const travel = track - width;
        const left = travel > 0 ? Math.round((scroll.scrollLeft / maxScroll) * travel) : 0;
        thumb.style.width = width + 'px';
        thumb.style.left = left + 'px';
    },

    openAddMealToday() {
        this._aamDate = null;
        this._aamEditName = null;
        this._aamEditType = null;
        this.navigate('addmeal');
    },

    openAddCostToday() {
        this.navigate('addcost');
    },

    openAddDepositToday() {
        this.navigate('adddeposit');
    },

    _aamMembers: null,
    _aamOrphans: null,
    aamTab: 'meal',

    async loadAddMeal() {
        if (!this.messId) return;
        this._watchTablePrefs();
        if (!this.checkPerm('mealEntry')) { this.navigate('meals'); return; }
        // The Meal / Special Meal pick stays put across date changes; only
        // entering the page (see navigate) starts on the Meal tab.
        if (this.aamTab !== 'special') this.aamTab = 'meal';
        const now = new Date();
        const dateKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        if (!this._aamDate) this._aamDate = dateKey;
        const dd = new Date(this._aamDate + 'T00:00:00');
        const dateStr = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})} ${dd.getFullYear()}`;
        const dateEl = document.getElementById('aam-date-text');
        if (dateEl) dateEl.textContent = dateStr;
        const members = await this._cachedMembers();
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare(members[b]?.name || ''));
        this._aamMembers = mids.map(id => ({ name: (members[id] || {}).name || 'Unknown' }));
        const memberNames = this._aamMembers.map(m => m.name);
        if (!this._aamSpecialMoneyBy) this._aamSpecialMoneyBy = 'Manager';
        this._aamData = {};
        this._aamOriginal = {};
        this._aamOrphans = [];
        const existing = await this._mealsForDay(this._aamDate);
        this._aamMembers.forEach(m => {
            const em = existing[m.name] || {};
            const vals = {
                breakfast: em.breakfast || 0, lunch: em.lunch || 0,
                dinner: em.dinner || 0, special: em.special || 0
            };
            this._aamData[m.name] = Object.assign({}, vals);
            this._aamOriginal[m.name] = vals;
        });
        const curNameSet = new Set(this._aamMembers.map(m => m.name));
        Object.keys(existing)
            .filter(n => n !== 'Manager' && !curNameSet.has(n) && ((existing[n]?.breakfast || 0) + (existing[n]?.lunch || 0) + (existing[n]?.dinner || 0)) > 0)
            .sort((a, b) => a.localeCompare(b))
            .forEach(n => this._aamOrphans.push({
                name: n,
                breakfast: existing[n].breakfast || 0,
                lunch: existing[n].lunch || 0,
                dinner: existing[n].dinner || 0,
                special: existing[n].special || 0
            }));
        /* Replay the Special Meal items saved for this date so the item rows
           and Expense from show up and stay editable. */
        const bazItems = await this._cachedBazarItems();
        const specialKeys = [];
        let specialTotal = 0, specialBy = '', savedItems = null;
        Object.keys(bazItems).forEach(k => {
            const b = bazItems[k] || {};
            if ((b.name || '').trim().toLowerCase() !== 'special meal') return;
            if ((b.date || '') !== this._aamDate) return;
            specialKeys.push(k);
            specialTotal += parseFloat(b.cost) || 0;
            if (!savedItems && Array.isArray(b.items) && b.items.length) savedItems = b.items;
            if (!specialBy && b.memberId) specialBy = b.memberId;
        });
        this._aamSpecialKeys = specialKeys;
        if (savedItems) {
            this._aamSpecialItems = savedItems.map(it => ({
                name: it.name || '', qty: it.qty != null ? String(it.qty) : '',
                unit: it.unit || '', cost: it.cost != null ? String(it.cost) : ''
            }));
        } else if (specialTotal > 0) {
            this._aamSpecialItems = [{ name: 'Special Meal', qty: '', unit: 'kg', cost: String(Math.round(specialTotal * 100) / 100) }];
        } else {
            this._aamSpecialItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];
        }
        if (specialKeys.length) {
            this._aamSpecialMoneyBy = specialBy || this._aamSpecialMoneyBy;
        }
        this._renderAamSpecialPanel();
        this._renderAamCards();
        this._bzItemNameSuggestions();
        if (this._aamEditName) {
            this._aamEditName = null;
            this._aamEditType = null;
        }
    },

    /* Meal / Special Meal pills at the top of Add Meal, using the same row as
       Add Expense. Switching only redraws the cards, so counts typed on the
       other tab are kept. */
    aamSwitchTab(tab) {
        this.aamTab = tab === 'special' ? 'special' : 'meal';
        document.querySelectorAll('#page-addmeal .bz-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === this.aamTab));
        this._renderAamCards();
        this.aamRenderTotal();
    },

    /* Total of the Special Meal item rows, shown at the right of the tabs
       like the total on Add Expense. */
    aamRenderTotal() {
        const el = document.getElementById('aam-header-total');
        if (!el) return;
        el.style.display = this.aamTab === 'special' ? '' : 'none';
        const sum = (this._aamSpecialItems || []).reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
        el.textContent = '৳ ' + this.fmtNum(sum);
    },

    /* Special Meal takes the item rows and Expense from from Add Expense
       above its own member counters. The cost is divided by each member's
       special meal count, so there is no member picker here. */
    _renderAamSpecialPanel() {
        const el = document.getElementById('aam-special-panel');
        if (!el) return;
        const names = (this._aamMembers || []).map(m => m.name);
        const payer = this._aamSpecialMoneyBy || 'Manager';
        const items = (this._aamSpecialItems && this._aamSpecialItems.length) ? this._aamSpecialItems : [{ name: '', qty: '', unit: 'kg', cost: '' }];
        const itemRows = items.map((it, idx) => `<div class="bz-item-row">${this.aamSpecialRowFieldsHtml(idx)}</div>`).join('');
        el.innerHTML = `
            <div id="aam-special-item-rows">${itemRows}</div>
            <div class="bz-add-row">
                <button class="bz-add-more" onclick="App.aamOpenFromText()"><span class="material-icons-round">note_add</span> <span data-lang-key="ae_add_from_text">Add from Text</span></button>
                <button class="bz-add-more" onclick="App.aamAddSpecialItem()"><span class="material-icons-round">add</span> Add another item</button>
            </div>
            <p class="bz-hint">Add each item on its own line. The Analysis page can then show which items cost you the most.</p>
            <div class="dep-label">Expense from:</div>
            <div class="bz-util-money-wrap"><select id="aam-special-money-by" class="bz-util-money-select" onchange="App._aamSpecialMoneyBy=this.value">
                ${['Manager'].concat(names).map(n => `<option value="${n}"${n === payer ? ' selected' : ''}>${n}</option>`).join('')}
            </select><span class="material-icons-round">expand_more</span></div>`;
        this.aamRenderTotal();
    },

    /* Special Meal item rows: the same Item name / Qty / Expense rows and the
       same Add another item / Add from Text buttons as Add Expense. */
    aamSpecialRowFieldsHtml(idx) {
        const it = (this._aamSpecialItems || [])[idx] || {};
        const cur = it.unit ?? 'kg';
        const units = ['', 'kg', 'g', 'L', 'ml', 'pcs'];
        const opts = units.map(u => `<button type="button" class="bz-unit-opt${u === cur ? ' active' : ''}" data-unit="${u}" onclick="App.aamPickSpecialUnit(${idx},'${u}')">${u || '-'}</button>`).join('');
        return `<div class="bz-input-wrap"><span class="material-icons-round">shopping_bag</span><input class="bz-input" data-name-list="bz-item-name-list" placeholder="Item name" value="${this.esc(it.name || '')}" oninput="App.aamUpdateSpecialItem(${idx},'name',this.value)"></div>
            <div class="bz-qty-wrap"><input class="bz-input bz-qty-input" type="number" min="0" step="any" placeholder="Qty" value="${this.esc(String(it.qty || ''))}" oninput="App.aamUpdateSpecialItem(${idx},'qty',this.value)"><div class="bz-unit-picker"><button type="button" class="bz-unit-btn" id="aam-unit-btn-${idx}" onclick="App.aamToggleSpecialUnit(${idx})">${this.esc(cur || '-')}<span class="material-icons-round">expand_more</span></button><div class="bz-unit-menu" id="aam-unit-menu-${idx}" style="display:none">${opts}</div></div></div>
            <div class="bz-input-wrap bz-cost-wrap"><input class="bz-input" type="number" placeholder="Cost" value="${this.esc(String(it.cost || ''))}" oninput="App.aamUpdateSpecialItem(${idx},'cost',this.value)"></div>`;
    },

    aamRenderSpecialRows() {
        const div = document.getElementById('aam-special-item-rows');
        if (div) {
            if (!(this._aamSpecialItems || []).length) this._aamSpecialItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];
            div.innerHTML = this._aamSpecialItems.map((it, idx) => `<div class="bz-item-row">${this.aamSpecialRowFieldsHtml(idx)}</div>`).join('');
        }
        this.aamRenderTotal();
    },

    aamUpdateSpecialItem(idx, field, val) {
        if (!this._aamSpecialItems || !this._aamSpecialItems[idx]) return;
        this._aamSpecialItems[idx][field] = val;
        this.aamRenderTotal();
    },

    aamAddSpecialItem() {
        if (!Array.isArray(this._aamSpecialItems)) this._aamSpecialItems = [];
        this._aamSpecialItems.push({ name: '', qty: '', unit: 'kg', cost: '' });
        const div = document.getElementById('aam-special-item-rows');
        if (!div) return;
        const idx = this._aamSpecialItems.length - 1;
        const row = document.createElement('div');
        row.className = 'bz-item-row';
        row.innerHTML = this.aamSpecialRowFieldsHtml(idx);
        div.appendChild(row);
        this.aamRenderTotal();
    },

    aamToggleSpecialUnit(idx) {
        const menu = document.getElementById(`aam-unit-menu-${idx}`);
        const btn = document.getElementById(`aam-unit-btn-${idx}`);
        if (!menu || !btn) return;
        const isOpen = menu.style.display !== 'none';
        document.querySelectorAll('.bz-unit-menu').forEach(m => m.style.display = 'none');
        if (!isOpen) {
            menu.style.display = 'flex';
            menu.style.position = 'fixed';
            menu.style.right = 'auto';
            menu.style.bottom = 'auto';
            menu.style.zIndex = '500';
            const r = btn.getBoundingClientRect();
            const menuW = menu.offsetWidth || 80;
            const menuH = menu.offsetHeight || 160;
            const openUp = (window.innerHeight - r.bottom) < (menuH + 8) && r.top > (menuH + 8);
            menu.style.top = (openUp ? Math.max(8, r.top - menuH - 4) : (r.bottom + 4)) + 'px';
            menu.style.left = Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8)) + 'px';
        }
        this._ensureUnitMenuCloser();
    },

    aamPickSpecialUnit(idx, unit) {
        if (this._aamSpecialItems && this._aamSpecialItems[idx]) this._aamSpecialItems[idx].unit = unit;
        const btn = document.getElementById(`aam-unit-btn-${idx}`);
        if (btn) btn.innerHTML = `${this.esc(unit || '-')}<span class="material-icons-round">expand_more</span>`;
        const menu = document.getElementById(`aam-unit-menu-${idx}`);
        if (menu) {
            menu.style.display = 'none';
            menu.querySelectorAll('.bz-unit-opt').forEach(o => o.classList.toggle('active', (o.dataset.unit || '') === (unit || '')));
        }
    },

    aamOpenFromText() {
        document.getElementById('modal-title').textContent = 'Add from Text';
        document.getElementById('modal-body').innerHTML = `
            <textarea id="bzft-text" class="bzft-textarea" rows="8" placeholder="চাল 5kg 300Dal 100&#10;peyaj 50&#10;আলু ৩০&#10;কাঁচামরিচ 250g 30"></textarea>
            <p class="bz-hint" data-lang-key="ae_ft_hint">Enter items one per line or separate them with commas: Name · Qty+Unit · Expense. Qty and unit are optional. Example: চাল 5kg 300, ডাল 100</p>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-btns bzft-btns">
                <button class="btn-modal-cancel" onclick="App.closeModal()">Cancel</button>
                <button class="btn-modal-cancel" onclick="App.bzftPaste()">Paste</button>
                <button class="btn-modal-add" onclick="App.aamFromTextSave()">Save</button>
            </div>`;
        this.applyLanguage();
        this.openModal();
        const ta = document.getElementById('bzft-text');
        if (ta) setTimeout(() => ta.focus(), 150);
    },

    aamFromTextSave() {
        const ta = document.getElementById('bzft-text');
        const text = ta ? ta.value : '';
        if (!text.trim()) { this.toast('Type or paste items first', 'error'); return; }
        const res = this.bzParseFromText(text);
        if (!res.items.length) { this.toast('No items found — check the format', 'error'); return; }
        this._aamSpecialItems = (this._aamSpecialItems || []).filter(i => (i.name || '').trim() || String(i.cost || '').trim());
        res.items.forEach(it => this._aamSpecialItems.push({ name: it.name, qty: it.qty, unit: it.unit || '', cost: it.cost }));
        this.aamRenderSpecialRows();
        this.closeModal();
        let msg = `Added ${res.items.length} item${res.items.length === 1 ? '' : 's'}`;
        if (res.skipped.length) msg += `, skipped ${res.skipped.length} line${res.skipped.length === 1 ? '' : 's'}`;
        this.toast(msg, res.skipped.length ? 'info' : 'success');
    },

    _renderAamCards() {
        const cardsEl = document.getElementById('aam-member-cards');
        if (!cardsEl) return;
        const special = this.aamTab === 'special';
        const viewHide = this._mealViewHide();
        const showBf = !viewHide.breakfast;
        const showLc = !viewHide.lunch;
        const showDn = !viewHide.dinner;
        const colors = ['#0b3d91','#0d4fb5','#1565C0','#08306b','#3b7bdd','#1976D2'];
        document.querySelectorAll('#page-addmeal .bz-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === this.aamTab));
        const lbl = document.getElementById('aam-section-label');
        if (lbl) lbl.textContent = special ? 'Set special meal counts' : 'Set member meal counts';
        const panel = document.getElementById('aam-special-panel');
        if (panel) panel.style.display = special ? '' : 'none';
        this.aamRenderTotal();
        let cardsHtml = '';
        (this._aamMembers || []).forEach((m, idx) => {
            const name = m.name;
            const bg = colors[idx % colors.length];
            const d = this._aamData[name] || { breakfast: 0, lunch: 0, dinner: 0, special: 0 };
            const total = special ? d.special : d.breakfast + d.lunch + d.dinner;
            let mealsHtml = '';
            if (special) {
                mealsHtml = `<div class="aam-meal-col"><label>Special</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','special',-1)">-</button><span class="aam-val" id="aam-sp-${idx}">${d.special}</span><button onclick="App.aamAdjust(${idx},'${name}','special',1)">+</button></div></div>`;
            } else {
                if (showBf) mealsHtml += `<div class="aam-meal-col"><label>Breakfast</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','breakfast',-1)">-</button><span class="aam-val" id="aam-bf-${idx}">${d.breakfast}</span><button onclick="App.aamAdjust(${idx},'${name}','breakfast',1)">+</button></div></div>`;
                if (showLc) mealsHtml += `<div class="aam-meal-col"><label>Lunch</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','lunch',-1)">-</button><span class="aam-val" id="aam-ln-${idx}">${d.lunch}</span><button onclick="App.aamAdjust(${idx},'${name}','lunch',1)">+</button></div></div>`;
                if (showDn) mealsHtml += `<div class="aam-meal-col"><label>Dinner</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','dinner',-1)">-</button><span class="aam-val" id="aam-dn-${idx}">${d.dinner}</span><button onclick="App.aamAdjust(${idx},'${name}','dinner',1)">+</button></div></div>`;
            }
            cardsHtml += `<div class="aam-card"><div class="aam-card-top"><div class="aam-avatar" style="background:${bg}20"><span style="color:${bg};font-size:18px;font-weight:700">${name.charAt(0).toUpperCase()}</span></div><span class="aam-name">${this.esc(name)}</span><span class="aam-total" id="aam-total-${idx}">Total: ${total}</span></div><div class="aam-meals-row">${mealsHtml}</div></div>`;
        });
        (this._aamOrphans || []).forEach(n => {
            const col = v => `<div class="aam-meal-col"><label>${v[0]}</label><div class="aam-counter" style="border-color:#ddd"><span class="aam-val" style="color:#9aa0a6">${v[1]}</span></div></div>`;
            const cols = special
                ? (n.special ? col(['Special', n.special]) : '')
                : (showBf ? col(['Breakfast', n.breakfast]) : '') + (showLc ? col(['Lunch', n.lunch]) : '') + (showDn ? col(['Dinner', n.dinner]) : '');
            cardsHtml += `<div class="aam-card" style="opacity:.72;border-style:dashed"><div class="aam-card-top"><div class="aam-avatar" style="background:#eceff1"><span style="color:#999;font-size:18px;font-weight:700">${(n.name.charAt(0) || '?').toUpperCase()}</span></div><span class="aam-name">${this.esc(n.name)}</span><span class="aam-total" style="color:#999">Total: ${special ? n.special : n.breakfast + n.lunch + n.dinner}</span></div><div class="aam-meals-row">${cols}</div></div>`;
        });
        cardsEl.innerHTML = cardsHtml || '<p class="empty-state" style="padding:20px;text-align:center;color:#999">No members</p>';
    },

    async showAddMeal(preType) {
        if (!this.messId) return;
        if (!this.checkPerm('mealEntry')) return;
        const members = await this._cachedMembers();
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare(members[b]?.name || ''));
        const viewHide = this._mealViewHide();
        const showBf = !viewHide.breakfast;
        const showLc = !viewHide.lunch;
        const showDn = !viewHide.dinner;
        const dateKey = `${new Date().getFullYear()}-${String(new Date().getMonth()+1).padStart(2,'0')}-${String(new Date().getDate()).padStart(2,'0')}`;
        this._aamDate = dateKey;
        const dd = new Date(dateKey + 'T00:00:00');
        const dateStr = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})}, ${dd.getFullYear()}`;
        const colors = ['#0b3d91','#0d4fb5','#1565C0','#08306b','#3b7bdd','#1976D2'];
        this._aamData = {};
        let cardsHtml = '';
        mids.forEach((mid, idx) => {
            const m = members[mid] || {};
            const name = m.name || 'Unknown';
            const bg = colors[idx % colors.length];
            this._aamData[name] = { breakfast: preType === 'breakfast' ? 1 : 0, lunch: preType === 'lunch' ? 1 : 0, dinner: preType === 'dinner' ? 1 : 0 };
            let mealsHtml = '';
            if (showBf) mealsHtml += `<div class="aam-meal-col"><label>Breakfast</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','breakfast',-1)">-</button><span class="aam-val" id="aam-bf-${idx}">${preType === 'breakfast' ? 1 : 0}</span><button onclick="App.aamAdjust(${idx},'${name}','breakfast',1)">+</button></div></div>`;
            if (showLc) mealsHtml += `<div class="aam-meal-col"><label>Lunch</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','lunch',-1)">-</button><span class="aam-val" id="aam-ln-${idx}">${preType === 'lunch' ? 1 : 0}</span><button onclick="App.aamAdjust(${idx},'${name}','lunch',1)">+</button></div></div>`;
            if (showDn) mealsHtml += `<div class="aam-meal-col"><label>Dinner</label><div class="aam-counter"><button onclick="App.aamAdjust(${idx},'${name}','dinner',-1)">-</button><span class="aam-val" id="aam-dn-${idx}">${preType === 'dinner' ? 1 : 0}</span><button onclick="App.aamAdjust(${idx},'${name}','dinner',1)">+</button></div></div>`;
            cardsHtml += `<div class="aam-card"><div class="aam-card-top"><div class="aam-avatar" style="background:${bg}20"><span style="color:${bg};font-size:18px;font-weight:700">${name.charAt(0).toUpperCase()}</span></div><span class="aam-name">${this.esc(name)}</span><span class="aam-total" id="aam-total-${idx}">Total: ${preType ? 1 : 0}</span></div><div class="aam-meals-row">${mealsHtml}</div></div>`;
        });
        document.getElementById('modal-title').textContent = 'Add Meal';
        document.getElementById('modal-body').innerHTML = `<div class="dep-label" data-lang-key="am_select_date">Select meal date</div><div class="dep-date" style="position:relative;cursor:pointer" onclick="App.aamPickDate()"><span class="material-icons-round">calendar_month</span> <span id="aam-date-text">${dateStr}</span><span class="material-icons-round" style="margin-left:auto;font-size:18px;color:#999">expand_more</span></div><div id="aam-cards-wrap">${cardsHtml || '<p class="empty-state">No members</p>'}</div>`;
        document.getElementById('modal-footer').innerHTML = `<div class="dep-footer-btns"><button class="btn-modal-add" onclick="App.aamSave()" style="width:100%;padding:12px;border-radius:10px">Add</button></div>`;
        this.applyLanguage();
        this.openModal();
    },

    aamAdjust(idx, name, field, delta) {
        if (!this._aamData || !this._aamData[name]) return;
        const v = Math.max(0, (this._aamData[name][field] || 0) + delta);
        this._aamData[name][field] = v;
        const map = { breakfast: 'bf', lunch: 'ln', dinner: 'dn', special: 'sp' };
        const el = document.getElementById(`aam-${map[field]}-${idx}`);
        if (el) el.textContent = v;
        const total = this.aamTab === 'special'
            ? (this._aamData[name].special || 0)
            : this._aamData[name].breakfast + this._aamData[name].lunch + this._aamData[name].dinner;
        const tel = document.getElementById(`aam-total-${idx}`);
        if (tel) tel.textContent = `Total: ${total}`;
    },

    aamOnDateChange(val) {
        if (!val) return;
        this._aamDate = val;
        const dd = new Date(val + 'T00:00:00');
        const txt = document.getElementById('aam-date-text');
        if (txt) txt.textContent = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})} ${dd.getFullYear()}`;
        if (this.currentPage === 'addmeal') this.loadAddMeal();
    },

    aamPickDate() { this._pickAppDate(this._aamDate, v => this.aamOnDateChange(v)); },

    async aamSave() {
        if (!this.messId || !this._aamData) return;
        const dateKey = this._aamDate;
        let normalMeals = 0, normalMembers = 0, specialMeals = 0, specialMembers = 0, removedMembers = 0;
        const offline = this._offline();
        const writes = [];
        const userName = this.currentUser?.displayName || 'Unknown';
        const specialItems = (this._aamSpecialItems || [])
            .filter(i => (i.name || '').trim() && (parseFloat(i.cost) || 0) > 0)
            .map(i => ({ name: (i.name || '').trim(), qty: String(i.qty || '').trim(), unit: String(i.unit || '').trim(), cost: Math.round((parseFloat(i.cost) || 0) * 100) / 100 }));
        const specialAmount = Math.round(specialItems.reduce((s, i) => s + i.cost, 0) * 100) / 100;
        /* The Special Meal cost goes to each member by their special meal count. */
        const specialCounts = {};
        let specialCountTotal = 0;
        Object.entries(this._aamData).forEach(([name, m]) => {
            const c = parseInt(m.special, 10) || 0;
            if (c > 0) { specialCounts[name] = c; specialCountTotal += c; }
        });
        if (specialAmount > 0 && !specialCountTotal) { this.toast('Set special meal count to divide the cost', 'error'); return; }
        const orig = this._aamOriginal || {};
        for (const [name, m] of Object.entries(this._aamData)) {
            const after = { breakfast: m.breakfast || 0, lunch: m.lunch || 0, dinner: m.dinner || 0, special: m.special || 0 };
            const before = orig[name] || { breakfast: 0, lunch: 0, dinner: 0, special: 0 };
            const oldTotal = (before.breakfast || 0) + (before.lunch || 0) + (before.dinner || 0) + (before.special || 0);
            const newTotal = after.breakfast + after.lunch + after.dinner + after.special;
            if (!oldTotal && !newTotal) continue;
            const changed = [];
            if (after.breakfast !== (before.breakfast || 0)) changed.push('Breakfast');
            if (after.lunch !== (before.lunch || 0)) changed.push('Lunch');
            if (after.dinner !== (before.dinner || 0)) changed.push('Dinner');
            if (after.special !== (before.special || 0)) changed.push('Special');
            const mealPayload = { lunch: after.lunch, dinner: after.dinner, breakfast: after.breakfast, special: after.special };
            writes.push(this._saveWrite(`messes/${this.messId}/meals/${dateKey}/${name}`, mealPayload, 'update'));
            if (oldTotal > 0) {
                // Compare with the saved counts for this date.
                // Log only when a count changed; skip when the save has no change.
                if (changed.length) {
                    if (newTotal === 0) {
                        writes.push(this._saveWrite(`messes/${this.messId}/mealHistory`, {
                            member: name, date: dateKey, type: changed.join(', '),
                            count: oldTotal, before, after,
                            action: 'removed', user: userName, createdAt: Date.now()
                        }, 'push'));
                        removedMembers++;
                    } else {
                        writes.push(this._saveWrite(`messes/${this.messId}/mealHistory`, {
                            member: name, date: dateKey, type: changed.join(', '),
                            count: newTotal, previous: oldTotal, before, after,
                            action: 'edited', user: userName, createdAt: Date.now()
                        }, 'push'));
                    }
                }
            } else if (newTotal > 0) {
                writes.push(this._saveWrite(`messes/${this.messId}/mealHistory`, {
                    member: name, date: dateKey, type: changed.join(', '),
                    count: newTotal, before, after,
                    action: 'added', user: userName, createdAt: Date.now()
                }, 'push'));
            }
            const nb = after.breakfast + after.lunch + after.dinner;
            if (nb) { normalMeals += nb; normalMembers++; }
            if (after.special) { specialMeals += after.special; specialMembers++; }
        }
        if (specialAmount > 0) {
            if (!this.canDo('bazarEntry')) {
                this.toast('Cost not added: Manage Expenses permission needed', 'error', 'toast-perm');
            } else {
                /* Editing a saved cost for this date replaces its old shares. */
                for (const k of (this._aamSpecialKeys || [])) {
                    writes.push(this._saveWrite(`messes/${this.messId}/bazarItems/${k}`, null, 'remove'));
                }
                this._aamSpecialKeys = [];
                /* Shares are kept in cents so they add back up to the total. */
                const shareNames = Object.keys(specialCounts);
                const totalCents = Math.round(specialAmount * 100);
                let leftCents = totalCents;
                shareNames.forEach((name, i) => {
                    const cents = i === shareNames.length - 1
                        ? leftCents
                        : Math.round(totalCents * specialCounts[name] / specialCountTotal);
                    leftCents -= cents;
                    writes.push(this._saveWrite(`messes/${this.messId}/bazarItems`, {
                        name: 'Special Meal', cost: cents / 100,
                        memberId: this._aamSpecialMoneyBy || 'Manager', splitWith: name,
                        date: dateKey, category: 'bazar', addedBy: userName, createdAt: Date.now(),
                        items: specialItems
                    }, 'push'));
                });
                this._aamSpecialItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];

            }
        }
        if (!normalMembers && !specialMembers && !removedMembers) { this.toast('Set at least one meal', 'error'); return; }
        // Close first and write afterwards: the form never waits on the network.
        try { this.closeModal(); } catch (e) {}
        this._skipCache.add('meals_month');
        this._cacheClearAll();
        if (offline) this.toast('Saved offline. Syncs when online', 'info');
        else {
            const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
            const msgs = [];
            if (normalMembers) msgs.push(`Saved ${plural(normalMeals, 'meal')} for ${plural(normalMembers, 'member')}.`);
            if (specialMembers) msgs.push(`Saved ${plural(specialMeals, 'special meal')} for ${plural(specialMembers, 'member')}.`);
            if (removedMembers) msgs.push(`Removed meals for ${plural(removedMembers, 'member')}.`);
            Promise.allSettled(writes).then(() => msgs.forEach(m => this.toast(m, 'success')));
        }
        this.navigate('meals');
    },

    mealCellClick(e, memberName, dateKey, mealType, currentVal, specialVal) {
        e.stopPropagation();
        if (!this.checkPerm('mealEntry')) return;
        const existing = document.querySelector('.meal-cell-popup');
        if (existing) existing.remove();
        const popup = document.createElement('div');
        popup.className = 'meal-cell-popup';
        const label = mealType.charAt(0).toUpperCase() + mealType.slice(1);
        const safeName = memberName.replace(/'/g, "\\'");
        let btns = '';
        if (currentVal > 0) btns += `<button onclick="App.mealDeleteCell('${safeName}','${dateKey}','${mealType}',${currentVal})"><span class="material-icons-round">delete</span> Delete ${label}</button>`;
        if (specialVal > 0) btns += `<button onclick="App.mealDeleteSpecial('${safeName}','${dateKey}',${specialVal})"><span class="material-icons-round">delete</span> Delete special (+${specialVal})</button>`;
        popup.innerHTML = btns;
        document.body.appendChild(popup);
        const rect = e.target.getBoundingClientRect();
        popup.style.top = (rect.bottom + 4) + 'px';
        popup.style.left = Math.min(rect.left, window.innerWidth - 160) + 'px';
        setTimeout(() => { document.addEventListener('click', function handler() { popup.remove(); document.removeEventListener('click', handler); }); }, 0);
    },

    async mealDeleteCell(memberName, dateKey, mealType, currentVal) {
        const popup = document.querySelector('.meal-cell-popup');
        if (popup) popup.remove();
        if (!this.messId) return;
        const userName = this.currentUser?.displayName || 'Unknown';
        const typeLabel = mealType.charAt(0).toUpperCase() + mealType.slice(1);
        try {
            await this._saveWrite(`messes/${this.messId}/meals/${dateKey}/${memberName}/${mealType}`, 0, 'set');
            await this._saveWrite(`messes/${this.messId}/mealHistory`, ({
                member: memberName, date: dateKey, type: typeLabel,
                count: currentVal, counts: { [mealType]: currentVal },
                action: 'removed', user: userName, createdAt: Date.now()
            }));
            this.toast(`${typeLabel} deleted for ${memberName}`, 'success');
            this._skipCache.add('meals_month');
            this._cacheClearAll();
            this.loadMeals();
        } catch (err) { console.error(err); this.toast('Delete failed', 'error'); }
    },

    async mealDeleteSpecial(memberName, dateKey, count) {
        const popup = document.querySelector('.meal-cell-popup');
        if (popup) popup.remove();
        if (!this.messId) return;
        const userName = this.currentUser?.displayName || 'Unknown';
        try {
            await this._saveWrite(`messes/${this.messId}/meals/${dateKey}/${memberName}/special`, 0, 'set');
            await this._saveWrite(`messes/${this.messId}/mealHistory`, ({
                member: memberName, date: dateKey, type: 'Special',
                count: count, counts: { special: count },
                action: 'removed', user: userName, createdAt: Date.now()
            }));
            this.toast(`Special meal deleted for ${memberName}`, 'success');
            this._skipCache.add('meals_month');
            this._cacheClearAll();
            this.loadMeals();
        } catch (err) { console.error(err); this.toast('Delete failed', 'error'); }
    },

    mealEditCell(memberName, dateKey, mealType) {
        const popup = document.querySelector('.meal-cell-popup');
        if (popup) popup.remove();
        this._aamDate = dateKey;
        this._aamEditName = memberName;
        this._aamEditType = mealType;
        this.navigate('addmeal');
    },

    /* ---- Meal Summary table: "Customise table" popup ----
       Same look as Meal Entry -> View Settings, saved per mess on this device,
       and only the manager (or a user with Manage Permissions) can change it. */
    _msumPrefs: null,
    _msumPrefsKey: null,
    _mealSummaryAllowed() { return this.userRole === 'admin' || this.canDo('togglePerms'); },
    _msumPrefKey() { return 'meal_summary_prefs_' + (this.messId || 'local'); },
    msumPrefs() {
        const key = this._msumPrefKey();
        if (!this._msumPrefs || this._msumPrefsKey !== key) {
            let p = {};
            const hasRemote = !!this._tablePrefs && this._tablePrefsMess === this.messId;
            const remote = hasRemote ? this._tablePrefs.summary : null;
            // The mess value wins; the device copy is only used before it loads.
            if (remote) { p = remote; }
            else if (!hasRemote) { try { p = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (e) { p = {}; } }
            this._msumPrefs = {
                breakdown: p.breakdown !== false,
                grid: p.grid !== undefined ? p.grid !== false : p.vlines !== false,
                bold: p.bold === true
            };
            this._msumPrefsKey = key;
        }
        return this._msumPrefs;
    },
    _msumSavePrefs() { try { localStorage.setItem(this._msumPrefKey(), JSON.stringify(this.msumPrefs())); } catch (e) {} },

    /* Both customisations belong to the mess, not the device: the manager (or a
       user with Manage Permissions) changes them once and every member sees the
       same table. They live at messes/<id>/settings/tablePrefs and are watched
       live, so an open table updates without a reload. */
    _watchTablePrefs() {
        if (!this.messId || typeof db === 'undefined' || !db) return;
        if (this._tablePrefsWatched === this.messId) return;
        if (this._tablePrefsRef && typeof this._tablePrefsRef.off === 'function') {
            try { this._tablePrefsRef.off(); } catch (e) {}
        }
        this._tablePrefsWatched = this.messId;
        this._tablePrefs = null;
        this._tablePrefsMess = this.messId;
        this._msumPrefs = null;
        this._msumPrefsKey = null;
        const ref = db.ref(`messes/${this.messId}/settings/tablePrefs`);
        this._tablePrefsRef = ref;
        ref.on('value', snap => {
            if (this._tablePrefsWatched !== this.messId) return;
            const v = snap.val() || {};
            const prevRows = JSON.stringify((this._tablePrefs || {}).mealRows || {});
            this._tablePrefs = v;
            this._tablePrefsMess = this.messId;
            this._msumPrefs = null;
            this._msumPrefsKey = null;
            this._applyMealSummaryPrefs();
            this._msumSavePrefs();
            if (JSON.stringify(v.mealRows || {}) !== prevRows && (this.currentPage === 'meals' || this.currentPage === 'addmeal')) {
                this.loadMeals();
            }
        }, () => {});
    },
    _saveTablePrefs(patch) {
        if (!this.messId || typeof db === 'undefined' || !db) return;
        try {
            db.ref(`messes/${this.messId}/settings/tablePrefs`).update(patch).catch(() => {});
        } catch (e) {}
    },
    _applyMealSummaryPrefs() {
        const t = document.getElementById('dash-meal-summary');
        const head = document.getElementById('msum-custom-btn');
        if (head) head.style.display = this._mealSummaryAllowed() ? '' : 'none';
        if (!t) return;
        const p = this.msumPrefs();
        t.classList.toggle('msum-bd-on', !!p.breakdown);
        t.classList.toggle('msum-grid', !!p.grid);
        t.classList.toggle('msum-bold', !!p.bold);
        this._applyUtilityPrefs();
    },

    /* Rent, Utilities & Others gets the same Customise table popup, minus the
       cost breakdown option. It is saved mess-wide next to the Meal Summary
       preferences and follows the same manager / Manage Permissions rule. */
    _utilPrefKey() { return 'util_summary_prefs_' + (this.messId || 'local'); },
    _utilPrefs() {
        let p = {};
        const hasRemote = !!this._tablePrefs && this._tablePrefsMess === this.messId;
        if (hasRemote && this._tablePrefs.utility) p = this._tablePrefs.utility;
        else if (!hasRemote) { try { p = JSON.parse(localStorage.getItem(this._utilPrefKey()) || '{}') || {}; } catch (e) { p = {}; } }
        return { grid: p.grid !== false, bold: p.bold === true };
    },
    _applyUtilityPrefs() {
        const btn = document.getElementById('util-custom-btn');
        if (btn) btn.style.display = this._mealSummaryAllowed() ? '' : 'none';
        const t = document.getElementById('dash-util-table');
        if (!t) return;
        const p = this._utilPrefs();
        t.classList.toggle('msum-grid', !!p.grid);
        t.classList.toggle('msum-bold', !!p.bold);
        this._fitTableNames();
    },

    /* Member names stay on one line in both dashboard tables. A long name
       first widens its column (up to a share of the card); only when the
       column cannot grow more does the name font step down, the same way the
       manager and month cards fit their text. */
    _fitTableNames() {
        if (!this._tableNamesFontHooked && document.fonts && document.fonts.ready) {
            this._tableNamesFontHooked = true;
            try { document.fonts.ready.then(() => this._fitTableNames()); } catch (e) {}
        }
        ['dash-meal-summary', 'dash-util-table'].forEach(id => {
            const t = document.getElementById(id);
            if (!t) return;
            const head = t.querySelector('thead th:first-child');
            const cells = [...t.querySelectorAll('tbody td.c-name')];
            if (!head || !cells.length) return;
            head.style.width = '';
            cells.forEach(c => { c.style.fontSize = ''; });
            const padOf = (c, side) => parseFloat(getComputedStyle(c)[side]) || 0;
            // Measure the text itself: the cell box is already as wide as the
            // column, so its width cannot say how much the text needs.
            const textW = c => {
                const r = document.createRange();
                r.selectNodeContents(c);
                const w = r.getBoundingClientRect().width;
                if (r.detach) r.detach();
                return w;
            };
            const padX = padOf(cells[0], 'paddingLeft') + padOf(cells[0], 'paddingRight');
            const need = Math.ceil(Math.max(...cells.map(textW)) + padX) + 2;
            const wrap = t.closest('.adash-table-wrap');
            const avail = (wrap ? wrap.clientWidth : t.clientWidth) - 2;
            // A fixed-layout table keeps its columns where the card puts them,
            // so the name column must be widened by hand. With the default
            // layout the browser grows the column on its own.
            const fixedLayout = getComputedStyle(t).tableLayout === 'fixed';
            if (fixedLayout && avail > 0 && need > head.getBoundingClientRect().width + 0.5) {
                head.style.width = Math.min(need, Math.round(avail * 0.45)) + 'px';
            }
            const fits = c => textW(c) <= c.clientWidth - padOf(c, 'paddingLeft') - padOf(c, 'paddingRight') + 0.5;
            const wrapFits = () => !wrap || wrap.scrollWidth <= wrap.clientWidth + 1;
            let size = parseFloat(getComputedStyle(cells[0]).fontSize) || 12;
            let guard = 0;
            while (guard++ < 14 && size > 9 && !(cells.every(fits) && wrapFits())) {
                size -= 1;
                cells.forEach(c => { c.style.fontSize = size + 'px'; });
            }
        });
    },
    openUtilitySummaryCustomise() {
        if (!this._mealSummaryAllowed()) {
            return this.toast('Only the manager or a user with Manage Permissions can change this.', 'error', 'toast-perm');
        }
        const p = this._utilPrefs();
        const rows = [
            { k: 'grid', title: 'Show Grid Lines', desc: 'Vertical and horizontal lines between the cells' },
            { k: 'bold', title: 'Bold every figure', desc: 'Every figure and the names get bold' }
        ];
        const body = document.getElementById('modal-body');
        body.innerHTML = `
            <p class="msum-opt-intro">Choose what the Rent, Utilities & Others table shows:</p>
            <div class="msum-opt-list">
                ${rows.map(r => `
                <label class="mv-opt msum-opt">
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">${r.title}</span>
                        <span style="display:block;font-size:12.5px;color:#777">${r.desc}</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="util-${r.k}" ${p[r.k] ? 'checked' : ''}><span class="toggle-slider"></span></span>
                </label>`).join('')}
            </div>`;
        document.getElementById('modal-title').textContent = 'Customize table';
        document.getElementById('modal-footer').innerHTML = '';
        document.getElementById('modal-overlay').classList.add('active');
        rows.forEach(r => {
            const cb = document.getElementById('util-' + r.k);
            cb.onchange = () => {
                if (!this._mealSummaryAllowed()) { cb.checked = !cb.checked; return; }
                const pref = this._utilPrefs();
                pref[r.k] = cb.checked;
                try { localStorage.setItem(this._utilPrefKey(), JSON.stringify(pref)); } catch (e) {}
                this._applyUtilityPrefs();
                this._saveTablePrefs({ utility: { grid: !!pref.grid, bold: !!pref.bold } });
            };
        });
    },
    openMealSummaryCustomise() {
        if (!this._mealSummaryAllowed()) {
            return this.toast('Only the manager or a user with Manage Permissions can change this.', 'error', 'toast-perm');
        }
        const p = this.msumPrefs();
        const rows = [
            { k: 'breakdown', title: 'Show the cost breakdown', desc: 'Meals, bazar and deposits under each name' },
            { k: 'grid', title: 'Show Grid Lines', desc: 'Vertical and horizontal lines between the cells' },
            { k: 'bold', title: 'Bold every figure', desc: 'Every figure and the names get bold' }
        ];
        const body = document.getElementById('modal-body');
        body.innerHTML = `
            <p class="msum-opt-intro">Choose what the Meal Summary table shows:</p>
            <div class="msum-opt-list">
                ${rows.map(r => `
                <label class="mv-opt msum-opt">
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">${r.title}</span>
                        <span style="display:block;font-size:12.5px;color:#777">${r.desc}</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="msum-${r.k}" ${p[r.k] ? 'checked' : ''}><span class="toggle-slider"></span></span>
                </label>`).join('')}
            </div>`;
        document.getElementById('modal-title').textContent = 'Customize table';
        document.getElementById('modal-footer').innerHTML = '';
        document.getElementById('modal-overlay').classList.add('active');
        rows.forEach(r => {
            const cb = document.getElementById('msum-' + r.k);
            cb.onchange = () => {
                if (!this._mealSummaryAllowed()) { cb.checked = !cb.checked; return; }
                const pref = this.msumPrefs();
                pref[r.k] = cb.checked;
                this._msumSavePrefs();
                this._applyMealSummaryPrefs();
                this._saveTablePrefs({ summary: { breakdown: !!pref.breakdown, grid: !!pref.grid, bold: !!pref.bold } });
            };
        });
    },

    /* The Meal Entry -> View choice (which meal rows are shown) can only be
       changed by the manager or a user with Manage Permissions, so the saved
       preference only applies to those users. Everyone else always sees all
       three meal rows, on Meal Entry and on Add Meal. */
    _mealViewAllowed() { return this.userRole === 'admin' || this.canDo('togglePerms'); },
    _mealViewHide() {
        if (this._tablePrefs && this._tablePrefsMess === this.messId) return this._tablePrefs.mealRows || {};
        try { return JSON.parse(localStorage.getItem('meal_view_hide') || '{}'); } catch (e) { return {}; }
    },

    showMealViewPopup() {
        if (this.userRole !== 'admin' && !this.canDo('togglePerms')) {
            return this.toast('Only the manager or a user with Manage Permissions can change this.', 'error', 'toast-perm');
        }
        const saved = this._mealViewHide();
        const bf = !saved.breakfast;
        const lc = !saved.lunch;
        const dn = !saved.dinner;
        const sp = !saved.special;
        const body = document.getElementById('modal-body');
        body.innerHTML = `
            <p style="margin:0 0 16px;font-size:14px;color:#777">Select which meal rows to show in the table:</p>
            <div style="display:flex;flex-direction:column;gap:12px">
                <label class="mv-opt">
                    <span style="font-size:20px">☕</span>
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">Breakfast</span>
                        <span style="display:block;font-size:12.5px;color:#777">Orange</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="view-bf" ${bf?'checked':''}><span class="toggle-slider"></span></span>
                </label>
                <label class="mv-opt">
                    <span style="font-size:20px">🍔</span>
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">Lunch</span>
                        <span style="display:block;font-size:12.5px;color:#777">Green</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="view-lc" ${lc?'checked':''}><span class="toggle-slider"></span></span>
                </label>
                <label class="mv-opt">
                    <span style="font-size:20px">🍽</span>
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">Dinner</span>
                        <span style="display:block;font-size:12.5px;color:#777">Blue</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="view-dn" ${dn?'checked':''}><span class="toggle-slider"></span></span>
                </label>
                <label class="mv-opt">
                    <span style="font-size:20px">⭐</span>
                    <span style="flex:1;min-width:0">
                        <span style="display:block;font-size:15px;font-weight:600">Special</span>
                        <span style="display:block;font-size:12.5px;color:#777">Purple</span>
                    </span>
                    <span class="toggle"><input type="checkbox" id="view-sp" ${sp?'checked':''}><span class="toggle-slider"></span></span>
                </label>
            </div>`;
        document.getElementById('modal-title').textContent = 'View Settings';
        document.getElementById('modal-footer').innerHTML = '';
        document.getElementById('modal-overlay').classList.add('active');
        const apply = () => {
            const hide = {};
            if (!document.getElementById('view-bf').checked) hide.breakfast = true;
            if (!document.getElementById('view-lc').checked) hide.lunch = true;
            if (!document.getElementById('view-dn').checked) hide.dinner = true;
            if (!document.getElementById('view-sp').checked) hide.special = true;
            if (!this._mealViewAllowed()) return;
            localStorage.setItem('meal_view_hide', JSON.stringify(hide));
            this._saveTablePrefs({ mealRows: hide });
            this.loadMeals();
        };
        document.getElementById('view-bf').onchange = apply;
        document.getElementById('view-lc').onchange = apply;
        document.getElementById('view-dn').onchange = apply;
        document.getElementById('view-sp').onchange = apply;
    },

    _mealHistFilter: 'deleted',
    setMealHistFilter(filter) {
        if (!['added', 'edited', 'deleted'].includes(filter)) return;
        this._mealHistFilter = filter;
        document.querySelectorAll('#mealhist-filters .amhist-filter').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
        this.loadMealHistory();
    },

    // Full meal history for all dates: Added / Edited / Deleted tabs, newest first.
    async loadMealHistory() {
        if (!this.messId) return;
        const filter = this._mealHistFilter || 'deleted';
        document.querySelectorAll('#mealhist-filters .amhist-filter').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
        const div = document.getElementById('mealhist-list');
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const histData = this._applyPending(`messes/${this.messId}/mealHistory`, await this._dbGet(`messes/${this.messId}/mealHistory`, 'mealHistory'));
            const norm = v => (v && v.action === 'removed') ? 'deleted' : (v && v.action === 'edited' ? 'edited' : 'added');
            const viewHide = this._mealViewHide() || {};
            const typeCols = [
                ['breakfast', 'Breakfast', '☕', 'amh-bf'],
                ['lunch', 'Lunch', '🍔', 'amh-lc'],
                ['dinner', 'Dinner', '🍽', 'amh-dn'],
                ['special', 'Special', '⭐', 'amh-sp']
            ];
            // Hidden meal types (View settings) do not show in history.
            const visibleTypes = typeCols.filter(c => !viewHide[c[0]]);
            const hiddenLabels = new Set(typeCols.filter(c => viewHide[c[0]]).map(c => c[1].toLowerCase()));
            const visTypeStr = v => (v.type || '').split(',').map(s => s.trim()).filter(s => s && !hiddenLabels.has(s.toLowerCase())).join(', ');
            // Only show history for the selected month.
            const selMonth = this.getSelMonth();
            const monthKey = selMonth.key;
            const entries = Object.entries(histData)
                .filter(([, v]) => {
                    if (!v || norm(v) !== filter) return false;
                    if (!v.date || !String(v.date).startsWith(monthKey)) return false;
                    // A record that only touches hidden meal types stays out of history.
                    if ((v.type || '').trim() && !visTypeStr(v)) return false;
                    return true;
                })
                .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
            if (!entries.length) {
                const none = { added: 'No added meals this month', edited: 'No edited meals this month', deleted: 'No deleted meals this month' };
                div.innerHTML = `<p class="empty-state">${none[filter]}</p>`;
                return;
            }
            // All members for the mini table, and saved meals for each entry date.
            let membersObj = {};
            try { membersObj = (await this._cachedMembers()) || {}; } catch (e) { membersObj = {}; }
            const baseMembers = Object.keys(membersObj)
                .filter(id => id.startsWith('member_'))
                .map(id => (membersObj[id] || {}).name || 'Unknown')
                .sort((a, b) => a.localeCompare(b));
            const dayCache = {};
            for (const [, v] of entries) {
                if (!v.date || dayCache[v.date] !== undefined) continue;
                try { dayCache[v.date] = (await this._mealsForDay(v.date)) || {}; } catch (e) { dayCache[v.date] = {}; }
            }
            const countMap = o => ({
                breakfast: o.breakfast || 0, lunch: o.lunch || 0,
                dinner: o.dinner || 0, special: o.special || 0
            });
            const legacyCounts = v => {
                const labels = (v.type || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
                if (labels.length === 1 && typeCols.some(c => c[0] === labels[0])) {
                    const o = { breakfast: 0, lunch: 0, dinner: 0, special: 0 };
                    o[labels[0]] = v.count || 0;
                    return o;
                }
                return null;
            };
            // Edited box: old→new (e.g. 1→2, 1→0). Deleted box: old→ (empty after arrow).
            const chgHtml = (from, to, del) => `<span class="amh-chg${del ? ' del' : ''}"><span class="from">${from}</span><span class="arw">→</span>${del ? '' : `<span class="to">${to}</span>`}</span>`;
            const valCell = (html, cls) => `<td class="amh-val-td${cls || ''}">${html}</td>`;

            // One card per meal date and user: same date changes by different users stay separate.
            const groups = {};
            entries.forEach(([k, v]) => {
                const dk = `${v.date || ''}|${v.user || ''}`;
                if (!groups[dk]) groups[dk] = [];
                groups[dk].push([k, v]);
            });
            const dayGroups = Object.keys(groups).map(gk => {
                const items = groups[gk].slice().sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
                const latest = items[items.length - 1][1];
                return { dateKey: latest.date || '', items, latest, latestAt: latest.createdAt || 0 };
            }).sort((a, b) => b.latestAt - a.latestAt);
            let html = '';
            dayGroups.forEach(g => {
                const dateKey = g.dateKey;
                const items = g.items; // oldest to newest
                const latest = g.latest;
                const act = norm(latest);
                const actColor = act === 'deleted' ? '#D32F2F' : act === 'edited' ? '#1565C0' : '#2E7D32';
                const actLabel = act === 'deleted' ? 'Deleted' : act === 'edited' ? 'Edited' : 'Added';
                const actVerb = act === 'deleted' ? 'Deleted by:' : act === 'edited' ? 'Edited by:' : 'Added by:';
                const created = new Date(latest.createdAt || 0);
                const dateStr = created.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = created.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const mealDate = dateKey ? new Date(dateKey + 'T00:00:00').toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
                const users = [...new Set(items.map(([, v]) => v.user).filter(Boolean))];
                const userStr = users.length ? users.join(', ') : '?';
                const changedMembers = [...new Set(items.map(([, v]) => v.member).filter(Boolean))];
                const typeLabels = [];
                items.forEach(([, v]) => {
                    visTypeStr(v).split(',').map(s => s.trim()).forEach(s => { if (s && !typeLabels.includes(s)) typeLabels.push(s); });
                });
                const shownType = typeLabels.join(', ') || '?';
                const typeColor = shownType.includes('Lunch') ? '#2E7D32' : shownType.includes('Dinner') ? '#1565C0' : shownType.includes('Special') ? '#6a1b9a' : '#E65100';
                // Day data by member and type.
                const editByMember = {};
                const delByMember = {};
                const addByMember = {};
                const legacyTotals = {};
                items.forEach(([, v]) => {
                    const m = v.member || '?';
                    if (act === 'edited') {
                        if (v.before && v.after) {
                            const b = countMap(v.before), a = countMap(v.after);
                            if (!editByMember[m]) editByMember[m] = { before: b, after: a };
                            else editByMember[m].after = a;
                        } else if (!editByMember[m] && !legacyTotals[m]) {
                            legacyTotals[m] = { count: v.count || 0 };
                        }
                    } else if (act === 'deleted') {
                        const c = v.before ? countMap(v.before) : (v.counts ? countMap(v.counts) : legacyCounts(v));
                        if (c) {
                            if (!delByMember[m]) delByMember[m] = countMap({});
                            ['breakfast', 'lunch', 'dinner', 'special'].forEach(t => {
                                if (c[t]) delByMember[m][t] = (delByMember[m][t] || 0) + c[t];
                            });
                        } else if (!delByMember[m] && !legacyTotals[m]) {
                            legacyTotals[m] = { count: v.count || 0 };
                        }
                    } else {
                        const c = v.after ? countMap(v.after) : (v.counts ? countMap(v.counts) : legacyCounts(v));
                        if (c) addByMember[m] = c;
                        else if (!addByMember[m] && !legacyTotals[m]) legacyTotals[m] = { count: v.count || 0 };
                    }
                });
                // Total meals touched on this day for the active tab.
                let dayMealCount = 0;
                if (act === 'edited') {
                    Object.values(editByMember).forEach(ed => { visibleTypes.forEach(c => { dayMealCount += ed.after[c[0]] || 0; }); });
                } else if (act === 'deleted') {
                    Object.values(delByMember).forEach(dm => { visibleTypes.forEach(c => { dayMealCount += dm[c[0]] || 0; }); });
                } else {
                    Object.values(addByMember).forEach(am => { visibleTypes.forEach(c => { dayMealCount += am[c[0]] || 0; }); });
                }
                Object.values(legacyTotals).forEach(x => { dayMealCount += x.count || 0; });
                // Columns = all members (Name); rows = visible meal types (Type).
                const day = dayCache[dateKey] || {};
                const members = baseMembers.slice();
                const addMember = n => { if (n && n !== 'Manager' && !members.includes(n)) members.push(n); };
                changedMembers.forEach(addMember);
                Object.keys(day).forEach(n => {
                    if (n === 'Manager' || members.includes(n)) return;
                    const dm = day[n] || {};
                    if ((dm.breakfast || 0) + (dm.lunch || 0) + (dm.dinner || 0) + (dm.special || 0) > 0) members.push(n);
                });
                if (!members.length) members.push('?');
                const memberRows = members.map(name => {
                    const baseMap = countMap(day[name] || {});
                    const cells = visibleTypes.map((c, colIdx) => {
                        const key = c[0];
                        let cellHtml = '', cls = '';
                        if (act === 'edited') {
                            const ed = editByMember[name];
                            if (ed) {
                                const b = ed.before[key] || 0, a = ed.after[key] || 0;
                                if (b !== a) cellHtml = chgHtml(b, a);
                                else cellHtml = a || '';
                            } else if (baseMap[key]) {
                                cellHtml = baseMap[key];
                            } else if (legacyTotals[name] && colIdx === 0) {
                                cellHtml = legacyTotals[name].count || '';
                            }
                        } else if (act === 'deleted') {
                            const dm = delByMember[name];
                            const n = dm ? (dm[key] || 0) : 0;
                            if (n) {
                                cellHtml = chgHtml(n, 0, true); cls = ' del';
                            } else if (baseMap[key]) {
                                cellHtml = baseMap[key];
                            } else if (legacyTotals[name] && colIdx === 0) {
                                cellHtml = chgHtml(legacyTotals[name].count || 0, 0, true); cls = ' del';
                            }
                        } else {
                            const am = addByMember[name];
                            if (am) {
                                const n = am[key] || 0;
                                if (n) cellHtml = n;
                                else if (baseMap[key]) cellHtml = baseMap[key];
                            } else if (baseMap[key]) {
                                cellHtml = baseMap[key];
                            } else if (legacyTotals[name] && colIdx === 0) {
                                cellHtml = legacyTotals[name].count || '';
                            }
                        }
                        return valCell(cellHtml, cls || (cellHtml ? '' : ' zero'));
                    }).join('');
                    return `<tr><td class="amh-member-td">${this.esc(name)}</td>${cells}</tr>`;
                }).join('');
                const typeHeads = visibleTypes.map(c => `<th class="amh-type-th ${c[3]}"><span class="amh-ico">${c[2]}</span><span class="amh-lbl">${c[1]}</span></th>`).join('');
                const miniHtml = visibleTypes.length ? `<div class="amealhist-mini"><table class="ameal-table amh-table"><thead><tr>
                        <th class="amh-corner"><span class="amh-corner-type">Type</span><span class="amh-corner-name">Name</span></th>
                        ${typeHeads}
                    </tr></thead><tbody>${memberRows}</tbody></table></div>` : '';
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="amealhist-daydate">Meal date: ${mealDate || '—'}</span>
                            <span class="amealhist-count">· ${dayMealCount} meal${dayMealCount === 1 ? '' : 's'}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user" style="color:${actColor}">${actVerb} ${this.esc(userStr)}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        ${miniHtml}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadMealHistory error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    // Meal History cards: open / close, then fit the corner labels of the mini
    // table once the card is visible.
    _toggleHistCard(el) {
        if (!el) return;
        el.classList.toggle('expanded');
        if (el.classList.contains('expanded')) {
            requestAnimationFrame(() => this._fitMealHistCorners());
            if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => this._fitMealHistCorners());
        }
    },

    // Corner cell of the Meal History mini table: the Type and Name labels turn
    // with the divider line (same angle), one above and one below it, centred on
    // the line. Each label is placed so its letters keep the same gap to the
    // line, whatever letters it has (a descender such as "yp" or none), and the
    // same gap to the cell border on its own side.
    _fitMealHistCorners() {
        if (!this._mealHistCornerBound) {
            this._mealHistCornerBound = true;
            window.addEventListener('resize', () => {
                if (document.querySelector('.amealhist-card.expanded .amh-corner')) this._fitMealHistCorners();
            });
        }
        const GAP = 11; // gap from the letters to the line, same for both labels
        document.querySelectorAll('.amealhist-mini .amh-corner').forEach(th => {
            const w = th.clientWidth, h = th.clientHeight;
            if (!w || !h) return;
            const typeEl = th.querySelector('.amh-corner-type');
            const nameEl = th.querySelector('.amh-corner-name');
            if (!typeEl || !nameEl) return;
            const a = Math.atan2(h, w);
            const sa = Math.sin(a), ca = Math.cos(a);
            const st = getComputedStyle(typeEl);
            const box = parseFloat(st.fontSize) || 15; // line-height is 1, so box = font size
            const ctx = this._amhCtx || (this._amhCtx = document.createElement('canvas').getContext('2d'));
            // Measure the letters at 10x size, then divide back, so the rounded
            // canvas ink numbers do not add a 1px error to the gap.
            const K = 10;
            ctx.font = `${st.fontStyle} ${st.fontWeight} ${box * K}px ${st.fontFamily}`;
            // Ink edges, measured from the label centre (negative = above center).
            const ink = el => {
                const m = ctx.measureText(el.textContent || '');
                const fa = (m.fontBoundingBoxAscent || box * K * 0.8) / K;
                const fd = (m.fontBoundingBoxDescent || box * K * 0.2) / K;
                const base = (fa - fd) / 2; // baseline below the box centre
                const asc = (m.actualBoundingBoxAscent || box * K * 0.72) / K;
                const desc = (m.actualBoundingBoxDescent || box * K * 0.2) / K;
                return { top: base - asc, bottom: base + desc };
            };
            const tInk = ink(typeEl), nInk = ink(nameEl);
            // Distance from the line to the label centre so the ink keeps GAP.
            const pT = GAP + tInk.bottom;   // label above the line: ink bottom faces it
            const pN = GAP - nInk.top;      // label below the line: ink top faces it
            th.style.setProperty('--amh-deg', (a * 180 / Math.PI).toFixed(2) + 'deg');
            th.style.setProperty('--amh-tx', (w / 2 + pT * sa).toFixed(1) + 'px');
            th.style.setProperty('--amh-ty', (h / 2 - pT * ca).toFixed(1) + 'px');
            th.style.setProperty('--amh-nx', (w / 2 - pN * sa).toFixed(1) + 'px');
            th.style.setProperty('--amh-ny', (h / 2 + pN * ca).toFixed(1) + 'px');
        });
    },

    _histMonthMatch(v, monthKey) {
        if (v && v.date) return String(v.date).startsWith(monthKey);
        const at = (v && (v.deletedAt || v.createdAt)) || 0;
        if (!at) return false;
        try { return new Date(at).toISOString().startsWith(monthKey); } catch (e) { return false; }
    },
    _syncHistTabs(id, filter) {
        document.querySelectorAll('#' + id + ' .amhist-filter').forEach(b => {
            b.classList.toggle('active', (b.getAttribute('data-filter') || '') === filter);
        });
    },
    _costHistFilter: 'deleted',
    setCostHistFilter(filter) {
        if (filter !== 'edited' && filter !== 'deleted') return;
        this._costHistFilter = filter;
        this._syncHistTabs('costhist-filters', filter);
        this.loadCostHistory();
    },
    async loadCostHistory() {
        if (!this.messId) return;
        const filter = this._costHistFilter || 'deleted';
        this._syncHistTabs('costhist-filters', filter);
        const div = document.getElementById('costhist-list');
        if (!div) return;
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const monthKey = this.getSelMonth().key;
            const edited = filter === 'edited';
            const path = edited ? `messes/${this.messId}/costHistory` : `messes/${this.messId}/costTrash`;
            const data = this._applyPending(path, (await this._dbGet(path, edited ? 'costHistory' : 'costTrash')) || {});
            const rows = Object.entries(data || {}).map(([k, v]) => Object.assign({ _key: k }, v || {}))
                .filter(v => this._histMonthMatch(v, monthKey))
                .sort((a, b) => ((b.createdAt || b.deletedAt || 0) - (a.createdAt || a.deletedAt || 0)));
            if (!rows.length) { div.innerHTML = `<p class="empty-state">No ${filter} expenses this month</p>`; return; }
            const actColor = edited ? '#1565C0' : '#D32F2F';
            const actVerb = edited ? 'Edited by:' : 'Deleted by:';
            const money = n => '৳' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
            let html = '';
            rows.forEach(v => {
                const when = v.createdAt || v.deletedAt || Date.now();
                const d = new Date(when);
                const dateStr = d.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = d.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const user = edited ? (v.user || '?') : (v.deletedBy || '?');
                const cat = v.category === 'utility' ? 'utility' : 'bazar';
                const catLabel = cat === 'utility' ? 'Rent, Utilities & Others' : 'Meal';
                const cost = Number(v.cost || 0);
                const prevCost = Number(v.previousCost != null ? v.previousCost : (v.before && v.before.cost) || 0);
                const expDate = v.date ? new Date(v.date + 'T00:00:00').toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
                const costChanged = edited && Math.round(prevCost * 100) !== Math.round(cost * 100);
                const amountTop = costChanged ? `${money(prevCost)} → ${money(cost)}` : money(cost);
                const amountDetail = amountTop;
                const b = v.before || null;
                const curName = v.name || 'Expense';
                const itemLine = (edited && b && b.name && b.name !== v.name)
                    ? `${this.esc(b.name)} → ${this.esc(curName)}` : this.esc(curName);
                const curFrom = v.memberId || (b && b.memberId) || '—';
                const moneyFromLine = (edited && b && b.memberId && String(b.memberId) !== String(v.memberId || ''))
                    ? `${this.esc(b.memberId)} → ${this.esc(v.memberId || '—')}` : this.esc(curFrom);
                let changes = '';
                if (edited && b) {
                    if ((b.category || 'bazar') !== cat) changes += `<div class="amealhist-detail-info"><strong>Type:</strong> ${b.category === 'utility' ? 'Rent, Utilities & Others' : 'Meal'} → ${catLabel}</div>`;
                    if ((b.date || '') !== (v.date || '')) changes += `<div class="amealhist-detail-info"><strong>Date:</strong> ${b.date || '—'} → ${v.date || '—'}</div>`;
                }
                const itemsHtml = (Array.isArray(v.items) && v.items.length)
                    ? `<div class="amealhist-detail-info"><strong>Items:</strong> ${this.esc(v.items.map(it => `${it.name || ''}${it.cost ? ' ৳' + it.cost : ''}`).join(', '))}</div>`
                    : '';
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="amealhist-name">${this.esc(v.name || 'Expense')}</span>
                            <span class="amealhist-dot" style="background:${actColor}"></span>
                            <span class="amealhist-type" style="color:${actColor};font-size:13px">${amountTop}</span>
                            <span class="amealhist-count">${catLabel}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user" style="color:${actColor}">${actVerb} ${this.esc(user)}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        <div class="amealhist-detail-info"><strong>Item:</strong> ${itemLine}</div>
                        <div class="amealhist-detail-info"><strong>Paid by:</strong> ${moneyFromLine}</div>
                        <div class="amealhist-detail-info"><strong>Expense date:</strong> ${expDate}</div>
                        <div class="amealhist-detail-info"><strong>Amount:</strong> ${amountDetail}</div>
                        <div class="amealhist-detail-info"><strong>Type:</strong> ${catLabel}</div>
                        ${changes}
                        ${itemsHtml}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadCostHistory error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },
    _depHistFilter: 'deleted',
    setDepHistFilter(filter) {
        if (filter !== 'edited' && filter !== 'deleted') return;
        this._depHistFilter = filter;
        this._syncHistTabs('dephist-filters', filter);
        this.loadDepHistory();
    },
    async loadDepHistory() {
        if (!this.messId) return;
        const filter = this._depHistFilter || 'deleted';
        this._syncHistTabs('dephist-filters', filter);
        const div = document.getElementById('dephist-list');
        if (!div) return;
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const monthKey = this.getSelMonth().key;
            const edited = filter === 'edited';
            const path = edited ? `messes/${this.messId}/depHistory` : `messes/${this.messId}/depTrash`;
            const [data, members] = await Promise.all([
                this._dbGet(path, edited ? 'depHistory' : 'depTrash'),
                this._cachedMembers()
            ]);
            const all = this._applyPending(path, data || {});
            if (members) this._depMembers = members;
            const memMap = members || {};
            const whoName = raw => {
                const s = String(raw || '');
                if (memMap[s] && memMap[s].name) return memMap[s].name;
                return s || '?';
            };
            const rows = Object.entries(all || {}).map(([k, v]) => Object.assign({ _key: k }, v || {}))
                .filter(v => this._histMonthMatch(v, monthKey))
                .sort((a, b) => ((b.createdAt || b.deletedAt || 0) - (a.createdAt || a.deletedAt || 0)));
            if (!rows.length) { div.innerHTML = `<p class="empty-state">No ${filter} deposits this month</p>`; return; }
            const actColor = edited ? '#1565C0' : '#D32F2F';
            const actVerb = edited ? 'Edited by:' : 'Deleted by:';
            const money = n => '৳' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
            let html = '';
            rows.forEach(v => {
                const when = v.createdAt || v.deletedAt || Date.now();
                const d = new Date(when);
                const dateStr = d.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = d.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const user = edited ? (v.user || '?') : (v.deletedBy || '?');
                const who = whoName(v.memberId);
                const cat = v.category === 'utility' ? 'utility' : 'meal';
                const catLabel = cat === 'utility' ? 'Rent, Utilities & Others' : 'Meal';
                const amount = Number(v.amount || 0);
                const prevAmount = Number(v.previousAmount != null ? v.previousAmount : (v.before && v.before.amount) || 0);
                const depDate = v.date ? new Date(v.date + 'T00:00:00').toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
                const amountChanged = edited && Math.round(prevAmount * 100) !== Math.round(amount * 100);
                const amountTop = amountChanged ? `${money(prevAmount)} → ${money(amount)}` : money(amount);
                const amountDetail = amountTop;
                const b = v.before || null;
                const bWho = (edited && b && b.memberId) ? whoName(b.memberId) : '';
                const moneyFromLine = (bWho && bWho !== who)
                    ? `${this.esc(bWho)} → ${this.esc(who)}` : this.esc(who);
                let changes = '';
                if (edited && b) {
                    if ((b.category || 'meal') !== cat) changes += `<div class="amealhist-detail-info"><strong>Category:</strong> ${b.category === 'utility' ? 'Rent, Utilities & Others' : 'Meal'} → ${catLabel}</div>`;
                    if ((b.date || '') !== (v.date || '')) changes += `<div class="amealhist-detail-info"><strong>Date:</strong> ${b.date || '—'} → ${v.date || '—'}</div>`;
                }
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="amealhist-name">${this.esc(who)}</span>
                            <span class="amealhist-dot" style="background:${actColor}"></span>
                            <span class="amealhist-type" style="color:${actColor};font-size:13px">${amountTop}</span>
                            <span class="amealhist-count">${catLabel}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user" style="color:${actColor}">${actVerb} ${this.esc(user)}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        <div class="amealhist-detail-info"><strong>Deposited by:</strong> ${moneyFromLine}</div>
                        <div class="amealhist-detail-info"><strong>Deposit date:</strong> ${depDate}</div>
                        <div class="amealhist-detail-info"><strong>Amount:</strong> ${amountDetail}</div>
                        <div class="amealhist-detail-info"><strong>Category:</strong> ${catLabel}</div>
                        ${changes}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadDepHistory error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },
    _noticeHistFilter: 'deleted',
    setNoticeHistFilter(filter) {
        if (filter !== 'edited' && filter !== 'deleted') return;
        this._noticeHistFilter = filter;
        this._syncHistTabs('noticehist-filters', filter);
        this.loadNoticeHistory();
    },
    async loadNoticeHistory() {
        if (!this.messId) return;
        const filter = this._noticeHistFilter || 'deleted';
        this._syncHistTabs('noticehist-filters', filter);
        const div = document.getElementById('noticehist-list');
        if (!div) return;
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const edited = filter === 'edited';
            const path = `messes/${this.messId}/noticeHistory`;
            const data = this._applyPending(path, (await this._dbGet(path, 'noticeHistory')) || {});
            const norm = v => (v && (v.action === 'removed' || v.action === 'deleted')) ? 'deleted' : 'edited';
            const rows = Object.entries(data || {}).map(([k, v]) => Object.assign({ _key: k }, v || {}))
                .filter(v => v && norm(v) === filter)
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            if (!rows.length) { div.innerHTML = `<p class="empty-state">No ${filter} notices yet</p>`; return; }
            const actColor = edited ? '#1565C0' : '#D32F2F';
            const actVerb = edited ? 'Edited by:' : 'Deleted by:';
            let html = '';
            rows.forEach(v => {
                const when = v.createdAt || 0;
                const d = new Date(when);
                const dateStr = d.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = d.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const user = v.user || '?';
                const body = v.body || '';
                const prevBody = v.previousBody || '';
                const flat = body.replace(/\s+/g, ' ').trim();
                const preview = flat.length > 50 ? flat.slice(0, 50) + '…' : (flat || 'Notice');
                const bodyLabel = edited ? 'New notice' : 'Deleted notice';
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="anotice-hist-preview">${this.esc(preview)}</span>
                            <span class="amealhist-dot" style="background:${actColor}"></span>
                            <span class="amealhist-type" style="color:${actColor};font-size:13px">${edited ? 'Edited' : 'Deleted'}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user" style="color:${actColor}">${actVerb} ${this.esc(user)}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        ${edited && prevBody && prevBody !== body ? `<div class="amealhist-detail-info"><strong>Before:</strong><div class="anotice-hist-body">${this.esc(prevBody)}</div></div>` : ''}
                        <div class="amealhist-detail-info"><strong>${bodyLabel}:</strong><div class="anotice-hist-body">${this.esc(body)}</div></div>
                        ${v.author ? `<div class="amealhist-detail-info"><strong>Author:</strong> ${this.esc(v.author)}</div>` : ''}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadNoticeHistory error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    async loadCostTrash() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const month = sm.key;
        const el = document.getElementById('costtrash-month');
        if (el) el.textContent = this.fmtMonth(sm.date);
        const div = document.getElementById('costtrash-list');
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const snap = await db.ref(`messes/${this.messId}/costTrash`).orderByChild('deletedAt').once('value');
            const entries = Object.entries(snap.val() || {})
                .filter(([, v]) => v.deletedAt && new Date(v.deletedAt).toISOString().startsWith(month))
                .sort((a, b) => (b[1].deletedAt || 0) - (a[1].deletedAt || 0));
            if (!entries.length) { div.innerHTML = '<p class="empty-state">No deleted costs this month</p>'; return; }
            let html = '';
            entries.forEach(([k, v]) => {
                const d = new Date(v.deletedAt || 0);
                const dateStr = d.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = d.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const catLabel = v.category === 'utility' ? 'Rent, Utilities & Others' : 'Meal';
                const catColor = v.category === 'utility' ? '#7B1FA2' : '#0b3d91';
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="amealhist-name">${this.esc(v.name || '?')}</span>
                            <span class="amealhist-dot" style="background:#D32F2F"></span>
                            <span class="amealhist-type" style="color:#D32F2F">৳${Number(v.cost || 0).toLocaleString()}</span>
                            <span class="amealhist-count">${catLabel}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user">Deleted by: ${this.esc(v.deletedBy || '?')}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        <div class="amealhist-detail-row">
                            <span class="amealhist-dot red"></span>
                            <span>Deleted by: <strong>${this.esc(v.deletedBy || '?')}</strong></span>
                            <span> · ${dateStr} ${timeStr}</span>
                        </div>
                        <div class="amealhist-detail-info">Expense: ৳${Number(v.cost || 0).toLocaleString()} — ${catLabel}</div>
                        ${v.addedBy ? `<div class="amealhist-detail-info">Originally added by: ${this.esc(v.addedBy)}</div>` : ''}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadCostTrash error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    async loadDepTrash() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const month = sm.key;
        const el = document.getElementById('deptrash-month');
        if (el) el.textContent = this.fmtMonth(sm.date);
        const div = document.getElementById('deptrash-list');
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const snap = await db.ref(`messes/${this.messId}/depTrash`).orderByChild('deletedAt').once('value');
            const entries = Object.entries(snap.val() || {})
                .filter(([, v]) => v.deletedAt && new Date(v.deletedAt).toISOString().startsWith(month))
                .sort((a, b) => (b[1].deletedAt || 0) - (a[1].deletedAt || 0));
            if (!entries.length) { div.innerHTML = '<p class="empty-state">No deleted deposits this month</p>'; return; }
            let html = '';
            entries.forEach(([k, v]) => {
                const d = new Date(v.deletedAt || 0);
                const dateStr = d.toLocaleString('en', { day: 'numeric', month: 'short', year: 'numeric' });
                const timeStr = d.toLocaleString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
                const members = this._depMembers || {};
                const memberName = (members[v.memberId] || {}).name || v.memberId || '?';
                const catLabel = v.category === 'utility' ? 'Rent, Utilities & Others' : 'Meal';
                const catColor = v.category === 'utility' ? '#7B1FA2' : '#0b3d91';
                html += `<div class="amealhist-card" onclick="App._toggleHistCard(this)">
                    <div class="amealhist-row">
                        <div class="amealhist-left">
                            <span class="amealhist-name">${this.esc(memberName)}</span>
                            <span class="amealhist-dot" style="background:#D32F2F"></span>
                            <span class="amealhist-type" style="color:#D32F2F">৳${Number(v.amount || 0).toLocaleString()}</span>
                            <span class="amealhist-count">${catLabel}</span>
                        </div>
                        <div class="amealhist-right">
                            <span class="amealhist-user">Deleted by: ${this.esc(v.deletedBy || '?')}</span>
                            <span class="amealhist-date">${dateStr} ${timeStr}</span>
                        </div>
                        <span class="material-icons-round ameatlhist-chevron">expand_more</span>
                    </div>
                    <div class="amealhist-detail">
                        <div class="amealhist-detail-row">
                            <span class="amealhist-dot red"></span>
                            <span>Deleted by: <strong>${this.esc(v.deletedBy || '?')}</strong></span>
                            <span> · ${dateStr} ${timeStr}</span>
                        </div>
                        <div class="amealhist-detail-info">Deposit: ৳${Number(v.amount || 0).toLocaleString()} — ${catLabel}</div>
                        ${v.addedBy ? `<div class="amealhist-detail-info">Originally added by: ${this.esc(v.addedBy)}</div>` : ''}
                    </div>
                </div>`;
            });
            div.innerHTML = html;
        } catch (e) { console.error('loadDepTrash error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    async loadBazarList() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const month = sm.key;
        document.getElementById('abazar-month').textContent = this.fmtMonth(sm.date);
        if (!this._bazarFilter) this._bazarFilter = 'bazar';
        const filterBtns = document.querySelectorAll('#abazar-filters .abazar-filter-btn');
        filterBtns.forEach(b => b.classList.toggle('active', b.dataset.filter === this._bazarFilter));
        const div = document.getElementById('abazar-list');
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const [bazarData, members] = await Promise.all([
                this._dbGet(`messes/${this.messId}/bazarItems`, 'bazarItems'),
                this._dbGet(`messes/${this.messId}/members`, 'members')
            ]);
            // Expenses saved while offline are not on the server yet, so keep
            // showing them on top of the fetched list until the queue syncs.
            this._applyPending(`messes/${this.messId}/bazarItems`, bazarData);
            this._allBazar = Object.entries(bazarData)
                .filter(([, v]) => v.date && v.date.startsWith(month))
                .sort((a, b) => (b[1].date || '').localeCompare(a[1].date || '') || (b[1].createdAt || 0) - (a[1].createdAt || 0));
            this._bazarMembers = members;
            if (!this._bazarMemberFilter) this._bazarMemberFilter = '';
            if (!this._bazarTypeFilter) this._bazarTypeFilter = '';
            if (!this._bazarSort) this._bazarSort = 'newest';
            if (!this._bazarView) this._bazarView = 'date';
            this._buildBazarDropdown();
            this._buildBazarTypeDropdown();
            this._syncBazarToolbar();
            this.renderBazarList();
            /* A new item must show in the name list right away. */
            this._bzItemNameSuggestions();
        } catch (e) { console.error('loadBazarList error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    _buildBazarDropdown() {
        const members = this._bazarMembers || {};
        const memberNames = Object.entries(members)
            .filter(([id]) => id.startsWith('member_'))
            .map(([, m]) => m.name).filter(Boolean);
        const nameSet = new Set(memberNames);
        const extra = new Set();
        (this._allBazar || []).forEach(([, v]) => {
            if (!v) return;
            const mName = ((members[v.memberId] || {}).name || v.memberId || '').trim();
            const sw = (v.splitWith || '').trim();
            if (mName && mName !== 'Manager' && !nameSet.has(mName)) extra.add(mName);
            if (sw && sw !== 'Manager' && !nameSet.has(sw)) extra.add(sw);
        });
        const allNames = memberNames.concat([...extra]).sort((a, b) => a.localeCompare(b));
        const memberFilter = this._bazarMemberFilter || '';
        const dd = document.getElementById('abazar-member-dropdown');
        if (!dd) return;
        let ddHtml = `<button class="abazar-member-dropdown-item${!memberFilter ? ' active' : ''}" data-member="" onclick="App.filterBazarMember('')">No Filter</button>`;
        ddHtml += `<button class="abazar-member-dropdown-item${memberFilter === 'Manager' ? ' active' : ''}" data-member="Manager" onclick="App.filterBazarMember('Manager')">Manager</button>`;
        allNames.forEach(n => { ddHtml += `<button class="abazar-member-dropdown-item${memberFilter === n ? ' active' : ''}" data-member="${this.esc(n)}" onclick="App.filterBazarMember('${this.esc(n)}')">${this.esc(n)}</button>`; });
        dd.innerHTML = ddHtml;
        const label = document.getElementById('abazar-member-label');
        if (label) label.textContent = memberFilter || 'No Filter';
    },

    _buildBazarTypeDropdown() {
        const typeFilter = this._bazarTypeFilter || '';
        const dd = document.getElementById('abazar-type-dropdown');
        if (!dd) return;
        const cat = (this._bazarFilter || 'bazar') === 'utility' ? 'utility' : 'bazar';
        const totals = {};
        (this._allBazar || [])
            .filter(([, v]) => (v.category || 'bazar') === cat)
            .forEach(([, v]) => {
                const n = (v.name || '').trim();
                if (!n) return;
                totals[n] = (totals[n] || 0) + (parseFloat(v.cost) || 0);
            });
        const types = Object.keys(totals).sort((a, b) => totals[b] - totals[a]);
        let ddHtml = `<button class="abazar-member-dropdown-item${!typeFilter ? ' active' : ''}" data-type="" onclick="App.filterBazarType('')">No Filter</button>`;
        types.forEach(t => { ddHtml += `<button class="abazar-member-dropdown-item${typeFilter === t ? ' active' : ''}" data-type="${this.esc(t)}" onclick="App.filterBazarType(this.dataset.type)">${this.esc(t)}</button>`; });
        dd.innerHTML = ddHtml;
        const label = document.getElementById('abazar-type-label');
        if (label) label.textContent = typeFilter || 'No Filter';
        const wrap = document.getElementById('abazar-type-filter');
        if (wrap) wrap.style.display = '';
    },

    filterBazar(filter) {
        this._bazarFilter = filter;
        document.querySelectorAll('#abazar-filters .abazar-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
        this._bazarTypeFilter = '';
        this._buildBazarTypeDropdown();
        this.renderBazarList();
    },

    _closeFilterDropdowns(except) {
        ['abazar-member-dropdown', 'abazar-type-dropdown', 'abazar-sort-dropdown',
         'abalance-member-dropdown', 'abalance-sort-dropdown'].forEach(id => {
            if (id === except) return;
            const e = document.getElementById(id);
            if (e) e.classList.remove('open');
        });
    },

    _sortLabel(mode) {
        return ({
            newest: 'Newest → Oldest',
            oldest: 'Oldest → Newest',
            largest: 'Largest → Smallest',
            smallest: 'Smallest → Largest'
        })[mode || 'newest'] || 'Newest → Oldest';
    },

    _sortEntries(arr, mode, field) {
        const a = arr.slice();
        const val = x => parseFloat(x[field]) || 0;
        const dt = x => (x.date || '').slice(0, 10);
        const ct = x => (x.createdAt || 0);
        const cmp = {
            newest: (x, y) => dt(y).localeCompare(dt(x)) || ct(y) - ct(x),
            oldest: (x, y) => dt(x).localeCompare(dt(y)) || ct(x) - ct(y),
            largest: (x, y) => val(y) - val(x) || dt(y).localeCompare(dt(x)) || ct(y) - ct(x),
            smallest: (x, y) => val(x) - val(y) || dt(y).localeCompare(dt(x)) || ct(y) - ct(x)
        };
        a.sort(cmp[mode] || cmp.newest);
        return a;
    },

    _syncBazarToolbar() {
        const sort = this._bazarSort || 'newest';
        const view = this._bazarView || 'date';
        const sl = document.getElementById('abazar-sort-label');
        if (sl) sl.textContent = this._sortLabel(sort);
        document.querySelectorAll('#abazar-sort-dropdown .abazar-member-dropdown-item').forEach(b => b.classList.toggle('active', (b.dataset.sort || 'newest') === sort));
        const vd = document.getElementById('abazar-view-date');
        if (vd) vd.classList.toggle('active', view === 'date');
        const vl = document.getElementById('abazar-view-list');
        if (vl) vl.classList.toggle('active', view === 'list');
    },

    _syncDepToolbar() {
        const sort = this._depSort || 'newest';
        const view = this._depView || 'date';
        const sl = document.getElementById('abalance-sort-label');
        if (sl) sl.textContent = this._sortLabel(sort);
        document.querySelectorAll('#abalance-sort-dropdown .abazar-member-dropdown-item').forEach(b => b.classList.toggle('active', (b.dataset.sort || 'newest') === sort));
        const vd = document.getElementById('abalance-view-date');
        if (vd) vd.classList.toggle('active', view === 'date');
        const vl = document.getElementById('abalance-view-list');
        if (vl) vl.classList.toggle('active', view === 'list');
    },

    toggleSortDropdown() {
        const dd = document.getElementById('abazar-sort-dropdown');
        this._closeFilterDropdowns('abazar-sort-dropdown');
        if (dd) dd.classList.toggle('open');
    },

    toggleDepSortDropdown() {
        const dd = document.getElementById('abalance-sort-dropdown');
        this._closeFilterDropdowns('abalance-sort-dropdown');
        if (dd) dd.classList.toggle('open');
    },

    setBazarSort(mode) {
        this._bazarSort = mode || 'newest';
        const dd = document.getElementById('abazar-sort-dropdown');
        if (dd) dd.classList.remove('open');
        this._syncBazarToolbar();
        this.renderBazarList();
    },

    setDepSort(mode) {
        this._depSort = mode || 'newest';
        const dd = document.getElementById('abalance-sort-dropdown');
        if (dd) dd.classList.remove('open');
        this._syncDepToolbar();
        this.renderDeposits();
    },

    setBazarView(mode) {
        this._bazarView = mode === 'list' ? 'list' : 'date';
        this._syncBazarToolbar();
        this.renderBazarList();
    },

    setDepView(mode) {
        this._depView = mode === 'list' ? 'list' : 'date';
        this._syncDepToolbar();
        this.renderDeposits();
    },

    toggleMemberDropdown() {
        const dd = document.getElementById('abazar-member-dropdown');
        this._closeFilterDropdowns('abazar-member-dropdown');
        if (dd) dd.classList.toggle('open');
    },

    toggleTypeDropdown() {
        const td = document.getElementById('abazar-type-dropdown');
        this._closeFilterDropdowns('abazar-type-dropdown');
        if (td) td.classList.toggle('open');
    },

    filterBazarMember(name) {
        this._bazarMemberFilter = name || '';
        const label = document.getElementById('abazar-member-label');
        if (label) label.textContent = name || 'No Filter';
        const dd = document.getElementById('abazar-member-dropdown');
        if (dd) dd.classList.remove('open');
        document.querySelectorAll('#abazar-member-dropdown .abazar-member-dropdown-item').forEach(b => b.classList.toggle('active', (b.dataset.member || '') === (name || '')));
        this.renderBazarList();
    },

    filterBazarType(name) {
        this._bazarTypeFilter = name || '';
        const label = document.getElementById('abazar-type-label');
        if (label) label.textContent = name || 'No Filter';
        const dd = document.getElementById('abazar-type-dropdown');
        if (dd) dd.classList.remove('open');
        document.querySelectorAll('#abazar-type-dropdown .abazar-member-dropdown-item').forEach(b => b.classList.toggle('active', (b.dataset.type || '') === (name || '')));
        this.renderBazarList();
    },

    _bazarUtilDetailHtml(i) {
        return `<div class="abazar-item-detail" style="display:none">
            <div class="abazar-item-detail-info">
                <span class="abazar-detail-dot green"></span>
                <span>Added by: <strong>${this.esc(i.addedBy || 'Unknown')}</strong></span>
                ${i.createdAt ? `<span> · ${new Date(i.createdAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>
            <div class="abazar-item-detail-row">${this.esc(this.bzDisplayName(i))} — ৳${this.fmtNum(parseFloat(i.cost)||0)} (personal, ${this.esc(i.splitWith || 'N/A')})</div>
            <div class="abazar-item-detail-btns">
                <button class="abazar-btn-delete" onclick="event.stopPropagation();App.deleteBazarItem('${i.key}')"><span class="material-icons-round">delete</span> Delete</button>
            </div>
        </div>`;
    },

    /* Special Meal cost is saved as one divided entry per member for the
       dashboard. The Expense List shows the real items instead: chal (Special) 100. */
    _bzIsSpecialGroup(i) {
        return (i.name || '').trim().toLowerCase() === 'special meal' && Array.isArray(i.items) && i.items.length > 0;
    },

    _bzExpandSpecialItems(list) {
        const seenDays = {};
        const out = [];
        (list || []).forEach(i => {
            if (!this._bzIsSpecialGroup(i)) { out.push(i); return; }
            const day = (i.date || '').slice(0, 10);
            if (seenDays[day]) return;
            seenDays[day] = true;
            const entries = (list || []).filter(x => this._bzIsSpecialGroup(x) && (x.date || '').slice(0, 10) === day);
            const gid = this._bzGroupId(entries);
            i.items.forEach((it, idx) => {
                const nm = (it.name || '').trim() || 'Special Meal';
                out.push({
                    ...i,
                    key: i.key + '_sp' + idx,
                    _specialItem: true,
                    _specialTag: true,
                    _specialGid: gid,
                    _specialIdx: idx,
                    name: nm,
                    qty: it.qty || '',
                    unit: it.unit || '',
                    cost: parseFloat(it.cost) || 0
                });
            });
        });
        return out;
    },

    _bzSpecialDetailHtml(i) {
        const info = `<div class="abazar-item-detail-info">
                <span class="abazar-detail-dot green"></span>
                <span>Added by: <strong>${this.esc(i.addedBy || 'Unknown')}</strong></span>
                ${i.createdAt ? `<span> · ${new Date(i.createdAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>`;
        const rows = (i.items || []).map(it => `<div class="abazar-item-detail-row">${this.esc((it.name || '').trim() || 'Special Meal')} — ৳${this.fmtNum(parseFloat(it.cost) || 0)}</div>`).join('');
        return `<div class="abazar-item-detail" style="display:none">
            ${info}
            ${rows}
            <div class="abazar-item-detail-btns">
                <button class="abazar-btn-delete" onclick="event.stopPropagation();App.deleteSpecialItem('${i._specialGid}', ${i._specialIdx})"><span class="material-icons-round">delete</span> Delete</button>
            </div>
        </div>`;
    },

    _bazarItemDetailHtml(i) {
        if (i._specialItem) return this._bzSpecialDetailHtml(i);
        return `<div class="abazar-item-detail" style="display:none">
            ${i.splitWith ? `<div class="abazar-detail-price">৳${this.fmtNum(parseFloat(i.cost)||0)} each</div>
            <div class="abazar-detail-split">${this.esc(i.splitWith)}</div>` : ''}
            <div class="abazar-item-detail-info">
                <span class="abazar-detail-dot green"></span>
                <span>Added by: <strong>${this.esc(i.addedBy || 'Unknown')}</strong></span>
                ${i.createdAt ? `<span> · ${new Date(i.createdAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>
            <div class="abazar-item-detail-row">${this.esc(this.bzDisplayName(i))} — ৳${this.fmtNum(parseFloat(i.cost)||0)}</div>
            ${i.editedBy ? `<div class="abazar-item-detail-info">
                <span class="abazar-detail-dot orange"></span>
                <span>Edited by: <strong>${this.esc(i.editedBy)}</strong></span>
                ${i.editedAt ? `<span> · ${new Date(i.editedAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>
            <div class="abazar-item-detail-row">${this.esc(this.bzDisplayName(i))} — ৳${this.fmtNum(parseFloat(i.cost)||0)}</div>` : ''}
            <div class="abazar-item-detail-btns">
                <button class="abazar-btn-delete" onclick="event.stopPropagation();App.deleteBazarItem('${i.key}')"><span class="material-icons-round">delete</span> Delete</button>
                <button class="abazar-btn-edit" onclick="event.stopPropagation();App.editBazarItem('${i.key}','${this.esc(i.name||'')}',${parseFloat(i.cost)||0},'${i.memberId||''}','${i.date||''}','${i.category||'bazar'}')"><span class="material-icons-round">edit</span> Edit</button>
            </div>
        </div>`;
    },

    _flatAddedMeta(i) {
        if (!i || (!i.addedBy && !i.createdAt)) return '';
        const parts = [`<span>Added by: ${this.esc(i.addedBy || 'Unknown')}</span>`];
        const d = new Date(i.createdAt || 0);
        if (i.createdAt && !isNaN(d)) {
            parts.push(`<span>Added on: ${d.getDate()} ${this.shortMon(d)}. ${d.getFullYear()} ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })}</span>`);
        }
        return `<div class="abazar-flat-meta">${parts.join('')}</div>`;
    },

    /* Keeps the keys behind one total row, so its Delete pill knows which items
       the total counts. */
    _bzGroupId(items) {
        this._bzTotalGroups = this._bzTotalGroups || {};
        const gid = 'g' + Object.keys(this._bzTotalGroups).length;
        this._bzTotalGroups[gid] = items.map(i => i.key);
        return gid;
    },

    /* Total row for the day's Special Meal items, placed after those items
       in both the list view and the date view. It is a plain total: each
       special item has its own single Delete. */
    _bzSpecialTotalBlockHtml(items) {
        if (!items || !items.length) return '';
        const total = items.reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
        return `<div class="abazar-total-block">
            <div class="abazar-total-row">
                <span class="abazar-total-label">Special total (${items.length} item${items.length > 1 ? 's' : ''})</span>
                <span class="abazar-total-amt">৳${this.fmtNum(total)}</span>
            </div>
        </div>`;
    },

    _bzTotalBlockHtml(label, amount, items, canEdit, editLabel) {
        const gid = this._bzGroupId(items);
        (this._bzGroupInfo = this._bzGroupInfo || {})[gid] = { label: editLabel || label, total: amount };
        return `<div class="abazar-total-block">
            <div class="abazar-total-row" onclick="App.toggleTotalDelete(this)">
                <span class="abazar-total-label">${this.esc(label)}</span>
                <span class="abazar-total-amt">৳${this.fmtNum(amount)} <span class="material-icons-round">expand_more</span></span>
            </div>
            <div class="abazar-total-del">
                <button class="abazar-del-pill" onclick="event.stopPropagation();App.deleteTotalItems('${gid}')"><span class="material-icons-round">delete</span> Delete all</button>
                ${canEdit ? `<button class="abazar-edit-pill" onclick="event.stopPropagation();App.editTotalItems('${gid}')"><span class="material-icons-round">edit</span> Edit</button>` : ''}
            </div>
        </div>`;
    },

    /* List view: one card per item, no date headings, and one total row after
       the last card of each date. Meal items get no total row. */
    _bazarFlatHtml(objs, members, showTotal) {
        let html = '<div class="abazar-flat-list">';
        let curDay = null;
        let dayItems = [];
        /* Cards of one bill type stay together and its total follows right
           after them: all Wi-Fi cards, Wi-Fi (4) 500, then all Rent cards,
           Rent (4) 11100. */
        const flushDay = () => {
            if (!dayItems.length) return;
            if (!showTotal) {
                /* Normal cards first, then the day's Special Meal cards and
                   their total row. */
                const sp = dayItems.filter(i => i._specialItem);
                const rest = dayItems.filter(i => !i._specialItem);
                rest.forEach(i => { html += this._bazarFlatCardHtml(i, members); });
                sp.forEach(i => { html += this._bazarFlatCardHtml(i, members); });
                html += this._bzSpecialTotalBlockHtml(sp);
                dayItems = [];
                return;
            }
            const groups = {};
            const order = [];
            dayItems.forEach(i => {
                const n = this.bzDisplayName(i) || '-';
                if (!groups[n]) { groups[n] = []; order.push(n); }
                groups[n].push(i);
            });
            order.forEach(name => {
                const items = groups[name];
                items.forEach(i => { html += this._bazarFlatCardHtml(i, members); });
                const total = items.reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
                html += this._bzTotalBlockHtml(name + ' (' + items.length + ')', total, items, true, name);
            });
            dayItems = [];
        };
        objs.forEach(i => {
            const day = (i.date || '').slice(0, 10);
            if (curDay !== null && day !== curDay) flushDay();
            curDay = day;
            dayItems.push(i);
        });
        flushDay();
        return html + '</div>';
    },

    _bazarFlatCardHtml(i, members) {
        const isUtil = (i.category || 'bazar') === 'utility';
            const buyer = isUtil ? (i.splitWith || '') : ((members[i.memberId] || {}).name || i.memberId || '');
            const d = new Date((i.date || '').slice(0, 10) + 'T00:00:00');
            const dateStr = isNaN(d) ? '' : `${d.getDate()} ${this.shortMon(d)}, ${d.getFullYear()}`;
            const line = [dateStr, buyer ? 'Paid by: ' + this.esc(buyer) : ''].filter(Boolean).join(' · ');
            /* A bill item opens nothing: the total row holds Delete and Edit. */
            return `<div class="abazar-flat-item">
                <div class="abazar-flat-head"${isUtil ? '' : ' onclick="App.toggleBazarItem(this)"'}> 
                    <div class="abazar-flat-info">
                        <h4>${this.esc(this.bzDisplayName(i))}</h4>
                        <p>${line}</p>
                        ${this._flatAddedMeta(i)}
                    </div>
                    <span class="abazar-flat-amount">৳${this.fmtNum(parseFloat(i.cost)||0)}${isUtil ? '' : ' <span class="material-icons-round">expand_more</span>'}</span>
                </div>
                ${isUtil ? '' : this._bazarItemDetailHtml(i)}
            </div>`;
    },

    renderBazarList() {
        const filter = this._bazarFilter || 'bazar';
        let items = filter === 'all' ? (this._allBazar || []) : (this._allBazar || []).filter(([, v]) => (v.category || 'bazar') === filter);
        const members = this._bazarMembers || {};
        const isUtility = filter === 'utility';
        const memberFilter = this._bazarMemberFilter || '';
        if (memberFilter) {
            items = items.filter(([, v]) => {
                if (memberFilter === 'Manager') return !v.memberId || v.memberId === 'Manager';
                if (isUtility) return (v.splitWith || '').trim() === memberFilter;
                const mName = (members[v.memberId] || {}).name || v.memberId || '';
                return mName.trim() === memberFilter;
            });
        }
        const typeFilter = this._bazarTypeFilter || '';
        if (typeFilter) {
            items = items.filter(([, v]) => (v.name || '').trim() === typeFilter);
        }

        if (isUtility) {
            items = items.map(([k, v]) => {
                const count = v.splitWith ? 1 : 0;
                return [k, { ...v, _count: count }];
            });
        }

        const total = items.reduce((s, [, v]) => s + (parseFloat(v.cost) || 0), 0);
        const totalEl = document.getElementById('abazar-filter-total');
        if (totalEl) totalEl.textContent = items.length ? '৳ ' + this.fmtNum(total) : '';
        const div = document.getElementById('abazar-list');
        if (!items.length) { div.innerHTML = '<p class="empty-state">No cost items this month</p>'; return; }
        const objs = items.map(([k, v]) => ({ key: k, ...v }));
        const sort = this._bazarSort || 'newest';
        const view = this._bazarView || 'date';
        this._bzTotalGroups = {};
        if (view === 'list') { div.innerHTML = this._bazarFlatHtml(this._bzExpandSpecialItems(this._sortEntries(objs, sort, 'cost')), members, isUtility); return; }
        const grouped2 = {};
        objs.forEach(i => {
            const day = i.date.slice(0, 10);
            (grouped2[day] = grouped2[day] || []).push(i);
        });
        let dayEntries = Object.entries(grouped2);
        if (sort === 'oldest') dayEntries.sort((a, b) => a[0].localeCompare(b[0]));
        let html = '';
        dayEntries.forEach(([day, dayItems0], dayIdx) => {
            const dayItems = this._sortEntries(dayItems0, sort, 'cost');
            const dayShown = this._bzExpandSpecialItems(dayItems);
            const d = new Date(day + 'T00:00:00');
            const dayTotal = dayItems.reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
            const expanded = dayIdx === 0;
            html += `<div class="abazar-day-card">
                <div class="abazar-day-head${expanded ? ' expanded' : ''}" onclick="App.toggleDayCard(this)">
                    <div class="abazar-day-info"><h3>${d.getDate()} ${this.shortMon(d)}, ${d.toLocaleDateString('en',{weekday:'long'})}</h3><p>${dayShown.length} item${dayShown.length>1?'s':''}</p></div>
                    <span class="abazar-day-total">৳${this.fmtNum(dayTotal)}</span>
                    <span class="material-icons-round">expand_more</span>
                </div>
                <div class="abazar-day-items${isUtility ? ' abazar-util-grid' : ''}" style="${expanded?'':'display:none'}">
                    <div class="abazar-day-items-head${isUtility ? ' abazar-util-grid' : ''}"><span>ITEM</span>${isUtility ? '<span>MEMBER</span><span>EACH</span>' : '<span>PAID BY</span>'}<span>TOTAL</span></div>
                    ${isUtility ? (() => {
                        let html2 = '';
                        const utilItems = dayItems.filter(i => (i.category || 'bazar') === 'utility');
                        const nonUtilItems = dayItems.filter(i => (i.category || 'bazar') !== 'utility');
                        const groups = {};
                        utilItems.forEach(i => {
                            const n = i.name || '-';
                            if (!groups[n]) groups[n] = [];
                            groups[n].push(i);
                        });
                        Object.entries(groups).forEach(([typeName, items]) => {
                            const groupTotal = items.reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
                            items.forEach(i => {
                                const each = i._count ? Math.round((parseFloat(i.cost) || 0) / i._count * 100) / 100 : parseFloat(i.cost) || 0;
                                html2 += `<div class="abazar-item-row abazar-util-grid">
                                <span class="abazar-item-name">${this.esc(this.bzDisplayName(i))}</span>
                                <span class="abazar-item-buyer">${this.esc(i.splitWith || '-')}</span>
                                <span class="abazar-item-each">৳${this.fmtNum(each)}</span>
                                <span class="abazar-item-cost">৳${this.fmtNum(parseFloat(i.cost)||0)}</span>
                            </div>`;
                            });
                            /* The whole bill type gets one total row. Its caret opens
                               Delete and Edit for every item in that bill. */
                            const gid = this._bzGroupId(items);
                            (this._bzGroupInfo = this._bzGroupInfo || {})[gid] = { label: typeName, total: groupTotal };
                            html2 += `<div class="abazar-total-block">
                                <div class="abazar-util-subtotal abazar-util-grid abazar-total-util" style="background:var(--bg);font-weight:700;font-size:13px" onclick="App.toggleTotalDelete(this)">
                                    <span>${this.esc(typeName)} (${items.length})</span><span></span><span></span>
                                    <span style="color:var(--primary)">৳${this.fmtNum(groupTotal)} <span class="material-icons-round">expand_more</span></span>
                                </div>
                                <div class="abazar-total-del">
                                    <button class="abazar-del-pill" onclick="event.stopPropagation();App.deleteTotalItems('${gid}')"><span class="material-icons-round">delete</span> Delete all</button>
                                    <button class="abazar-edit-pill" onclick="event.stopPropagation();App.editTotalItems('${gid}')"><span class="material-icons-round">edit</span> Edit</button>
                                </div>
                            </div>`;
                        });
                        nonUtilItems.forEach(i => {
                            const buyerName = (members[i.memberId]||{}).name || i.memberId || '-';
                            html2 += `<div class="abazar-item-row" onclick="App.toggleBazarItem(this)">
                            <span class="abazar-item-name">${this.esc(this.bzDisplayName(i))}</span>
                            <span class="abazar-item-buyer">${this.esc(buyerName)}</span>
                            <span class="abazar-item-cost">৳${this.fmtNum(parseFloat(i.cost)||0)} <span class="material-icons-round">expand_more</span></span>
                        </div>
                        ${this._bazarItemDetailHtml(i)}`;
                        });
                        return html2;
                    })() : (() => {
                        let html2 = '';
                        const rowHtml = i => {
                            const buyerName = (members[i.memberId]||{}).name || i.memberId || '-';
                            return `<div class="abazar-item-row" onclick="App.toggleBazarItem(this)">
                            <span class="abazar-item-name">${this.esc(this.bzDisplayName(i))}</span>
                            <span class="abazar-item-buyer">${this.esc(buyerName)}</span>
                            <span class="abazar-item-cost">৳${this.fmtNum(parseFloat(i.cost)||0)} <span class="material-icons-round">expand_more</span></span>
                        </div>
                        ${this._bazarItemDetailHtml(i)}`;
                        };
                        const rest = dayShown.filter(i => !i._specialItem && (i.category || 'bazar') !== 'utility');
                        const sp = dayShown.filter(i => i._specialItem);
                        rest.forEach(i => { html2 += rowHtml(i); });
                        sp.forEach(i => { html2 += rowHtml(i); });
                        html2 += this._bzSpecialTotalBlockHtml(sp);
                        return html2;
                    })()}
                </div>
            </div>`;
        });
        div.innerHTML = html;
    },

    toggleTotalDelete(row) {
        const block = row.closest('.abazar-total-block');
        if (block) block.classList.toggle('open');
    },

    /* Deletes every item counted in one total row. */
    async deleteTotalItems(gid) {
        const keys = (this._bzTotalGroups || {})[gid] || [];
        if (!this.messId || !keys.length) return;
        if (!this.checkPerm('bazarEntry')) return;
        if (!confirm('Delete all ' + keys.length + ' items of this date?')) return;
        const userName = this.currentUser?.displayName || 'Unknown';
        for (const key of keys) {
            if (this._dropPendingWrite(key)) continue;
            const found = (this._allBazar || []).find(([k]) => k === key);
            if (found) {
                await this._saveWrite(`messes/${this.messId}/costTrash`, { ...found[1], deletedBy: userName, deletedAt: Date.now() }, 'push');
            }
            await this._saveWrite(`messes/${this.messId}/bazarItems/${key}`, null, 'remove');
        }
        this._cacheClearAll();
        this.loadBazarList();
        this.toast('Deleted!', 'success');
    },

    /* Deletes one item of a Special Meal group and splits the new total over
       the same members again. */
    async deleteSpecialItem(gid, idx) {
        const keys = (this._bzTotalGroups || {})[gid] || [];
        if (!this.messId || !keys.length) return;
        if (!this.checkPerm('bazarEntry')) return;
        const found = [];
        keys.forEach(k => {
            const f = (this._allBazar || []).find(([kk]) => kk === k);
            if (f) found.push({ key: k, val: f[1] });
        });
        if (!found.length) return;
        const oldItems = Array.isArray(found[0].val.items) ? found[0].val.items : [];
        idx = parseInt(idx, 10);
        if (!(idx >= 0 && idx < oldItems.length)) return;
        const itemName = (oldItems[idx].name || '').trim() || 'Special Meal';
        if (!confirm('Delete "' + itemName + '" from Special Meal?')) return;
        const newItems = oldItems.filter((_, j) => j !== idx);
        const userName = this.currentUser?.displayName || 'Unknown';
        if (!newItems.length) {
            for (const f of found) {
                if (this._dropPendingWrite(f.key)) continue;
                await this._saveWrite(`messes/${this.messId}/costTrash`, { ...f.val, deletedBy: userName, deletedAt: Date.now() }, 'push');
                await this._saveWrite(`messes/${this.messId}/bazarItems/${f.key}`, null, 'remove');
            }
        } else {
            const oldTotalCents = Math.round(found.reduce((s, f) => s + (parseFloat(f.val.cost) || 0), 0) * 100);
            const newTotalCents = Math.round(newItems.reduce((s, it) => s + (parseFloat(it.cost) || 0), 0) * 100);
            if (oldTotalCents !== newTotalCents) {
                const fv = found[0].val || {};
                const label = fv.name || 'Special Meal';
                const cat = fv.category || 'bazar';
                await this._saveWrite(`messes/${this.messId}/costHistory`, {
                    action: 'edited', group: true, name: label,
                    category: cat, cost: newTotalCents / 100, previousCost: oldTotalCents / 100,
                    before: { name: label, cost: oldTotalCents / 100, memberId: fv.memberId || '', date: fv.date || '', category: cat },
                    after: { name: label, cost: newTotalCents / 100, memberId: fv.memberId || '', date: fv.date || '', category: cat },
                    date: fv.date || '', memberId: fv.memberId || '', user: userName, createdAt: Date.now()
                }, 'push');
            }
            let leftCents = newTotalCents;
            for (let i = 0; i < found.length; i++) {
                const f = found[i];
                if (this._dropPendingWrite(f.key)) continue;
                const oldCents = Math.round((parseFloat(f.val.cost) || 0) * 100);
                const cents = i === found.length - 1
                    ? leftCents
                    : (oldTotalCents > 0 ? Math.round(newTotalCents * oldCents / oldTotalCents) : 0);
                leftCents -= cents;
                await this._saveWrite(`messes/${this.messId}/bazarItems/${f.key}`, {
                    ...f.val, cost: cents / 100, items: newItems
                }, 'update');
            }
        }
        this._cacheClearAll();
        this.loadBazarList();
        this.toast('Deleted!', 'success');
    },

    /* Edit every item of one total row: the new total is split again over the
       members of that bill. */
    editTotalItems(gid) {
        if (!this.checkPerm('bazarEntry')) return;
        const info = (this._bzGroupInfo || {})[gid];
        const keys = (this._bzTotalGroups || {})[gid] || [];
        if (!info || !keys.length) return;
        this._editGroupId = gid;
        document.getElementById('modal-title').textContent = 'Edit ' + info.label;
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group"><label>Total bill amount (৳)</label><input type="number" id="edit-group-amount" value="${info.total}"></div>
            <p class="bz-hint">${keys.length} member${keys.length > 1 ? 's' : ''} share this amount again.</p>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-btns">
                <button class="btn-modal-cancel" onclick="App.closeModal()">Cancel</button>
                <button class="btn-modal-add" onclick="App.saveTotalEdit()">Save</button>
            </div>`;
        this.openModal();
    },

    async saveTotalEdit() {
        if (!this.checkPerm('bazarEntry')) return;
        const keys = (this._bzTotalGroups || {})[this._editGroupId] || [];
        const total = parseFloat(document.getElementById('edit-group-amount').value) || 0;
        if (!keys.length) return;
        if (total <= 0) { this.toast('Enter amount', 'error'); return; }
        const each = Math.round(total / keys.length * 100) / 100;
        const userName = this.currentUser?.displayName || 'Unknown';
        const info = (this._bzGroupInfo || {})[this._editGroupId] || null;
        const first = (this._allBazar || []).find(([kk]) => keys.includes(kk));
        const fv = first ? (first[1] || {}) : {};
        const prevTotal = parseFloat(info ? info.total : fv.cost) || 0;
        const totalChanged = !!info && Math.round(prevTotal * 100) !== Math.round(total * 100);
        const editData = { cost: each, editedBy: userName, editedAt: Date.now() };
        for (const key of keys) {
            if (this._editPendingWrite(key, editData)) continue;
            await this._saveWrite(`messes/${this.messId}/bazarItems/${key}`, editData, 'update');
        }
        if (totalChanged) {
            const label = info.label || fv.name || 'Expense';
            const cat = fv.category || 'bazar';
            this._saveWrite(`messes/${this.messId}/costHistory`, {
                action: 'edited', itemKey: this._editGroupId, group: true, name: label,
                category: cat, cost: total, previousCost: prevTotal,
                before: { name: label, cost: prevTotal, memberId: fv.memberId || '', date: fv.date || '', category: cat },
                after: { name: label, cost: total, memberId: fv.memberId || '', date: fv.date || '', category: cat },
                date: fv.date || '', memberId: fv.memberId || '', user: userName, createdAt: Date.now()
            }, 'push');
        }
        this.closeModal();
        this._cacheClearAll();
        this.loadBazarList();
        this.toast('Updated!', 'success');
    },

    toggleBazarItem(el) {
        const detail = el.nextElementSibling;
        if (detail && detail.classList.contains('abazar-item-detail')) {
            const isOpen = detail.style.display !== 'none';
            detail.style.display = isOpen ? 'none' : 'block';
            el.classList.toggle('expanded', !isOpen);
        }
    },

    async deleteBazarItem(key) {
        if (!this.messId) return;
        if (!this.checkPerm('bazarEntry')) return;
        if (!confirm('Delete this cost item?')) return;
        if (this._dropPendingWrite(key)) {
            this._cacheClearAll();
            this.loadBazarList();
            this.toast('Deleted!', 'success');
            return;
        }
        const snap = this._offline() ? { val: () => null } : await db.ref(`messes/${this.messId}/bazarItems/${key}`).once('value');
        const item = snap.val();
        if (item) {
            const userName = this.currentUser?.displayName || 'Unknown';
            await this._saveWrite(`messes/${this.messId}/costTrash`, { ...item, deletedBy: userName, deletedAt: Date.now() }, 'push');
        }
        await this._saveWrite(`messes/${this.messId}/bazarItems/${key}`, null, 'remove');
        this._cacheClearAll();
        this.loadBazarList();
        this.toast('Deleted!', 'success');
    },

    _fmtLongDate(val) {
        const d = new Date((val || '').slice(0, 10) + 'T00:00:00');
        if (isNaN(d)) return val || '';
        return `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}, ${d.getFullYear()}`;
    },

    editBzPickDate() { this._openHiddenDate('edit-bz-date', 'edit-bz-date-hid', v => this.editBzOnDateChange(v)); },
    editBzOnDateChange(val) { this._applyHiddenDate('edit-bz-date', 'edit-bz-date-text', val); },
    editDepPickDate() { this._openHiddenDate('edit-dep-date', 'edit-dep-date-hid', v => this.editDepOnDateChange(v)); },
    editDepOnDateChange(val) { this._applyHiddenDate('edit-dep-date', 'edit-dep-date-text', val); },

    _openHiddenDate(targetId, hidId, onChange) {
        const target = document.getElementById(targetId);
        this._pickAppDate((target && target.value) || '', onChange);
    },

    /* A hidden date input only pops its picker inside the Android WebView; a
       desktop browser ignores it, so the web gets a real visible field. */
    _pickAppDate(currentVal, onChange) {
        const isNative = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
        if (isNative) {
            const oldInput = document.querySelector('.app-date-native');
            if (oldInput) oldInput.remove();
            const input = document.createElement('input');
            input.type = 'date';
            input.className = 'app-date-native';
            input.value = currentVal || new Date().toISOString().slice(0, 10);
            input.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0';
            input.oninput = () => { onChange(input.value); input.remove(); };
            document.body.appendChild(input);
            input.click();
            setTimeout(() => { try { input.showPicker(); } catch (e) {} }, 100);
            return;
        }
        const oldWrap = document.getElementById('app-date-overlay');
        if (oldWrap) oldWrap.remove();
        const start = (currentVal || new Date().toISOString().slice(0, 10)).slice(0, 10);
        const wrap = document.createElement('div');
        wrap.id = 'app-date-overlay';
        wrap.className = 'app-date-overlay';
        wrap.innerHTML = `<div class="app-date-card">
                <p class="app-date-title">Select date</p>
                <input type="date" id="app-date-input" class="app-date-input" value="${start}">
                <div class="app-date-btns">
                    <button type="button" class="app-date-btn app-date-cancel">Cancel</button>
                    <button type="button" class="app-date-btn app-date-ok">Done</button>
                </div>
            </div>`;
        document.body.appendChild(wrap);
        const input = wrap.querySelector('#app-date-input');
        const close = () => wrap.remove();
        const apply = () => { if (input.value) { onChange(input.value); close(); } };
        wrap.addEventListener('click', ev => {
            if (ev.target === wrap || ev.target.classList.contains('app-date-cancel')) close();
        });
        wrap.querySelector('.app-date-ok').addEventListener('click', apply);
        input.addEventListener('change', apply);
        setTimeout(() => { input.focus(); try { input.showPicker(); } catch (e) {} }, 50);
    },

    _applyHiddenDate(targetId, textId, val) {
        if (!val) return;
        const target = document.getElementById(targetId);
        if (target) target.value = val;
        const el = document.getElementById(textId);
        if (el) el.textContent = this._fmtLongDate(val);
    },

    editBazarItem(key, name, cost, memberId, date, category) {
        if (!this.checkPerm('bazarEntry')) return;
        this._editBzKey = key;
        const found = (this._allBazar || []).find(([k]) => k === key);
        const v = found ? found[1] : {};
        name = v.name ?? name ?? '';
        cost = v.cost ?? cost ?? 0;
        memberId = v.memberId ?? memberId ?? '';
        date = v.date ?? date ?? '';
        category = v.category ?? category ?? 'bazar';
        this._editBzOriginal = { name, cost: parseFloat(cost) || 0, memberId, date, category };
        const qty = v.qty ?? '';
        const unit = v.unit ?? 'kg';
        this._editBzCategory = category;
        const members = this._bazarMembers || {};
        const currentName = (members[memberId] || {}).name || memberId || 'Manager';
        const names = ['Manager', ...Object.entries(members).filter(([id]) => id.startsWith('member_')).map(([, m]) => m.name || 'Unknown').filter(n => n !== 'Manager')];
        const missingOpt = names.includes(currentName) ? '' : `<option value="${this.esc(currentName)}" selected disabled>${this.esc(currentName)} (deleted)</option>`;
        const dateVal = date || new Date().toISOString().slice(0,10);
        const isBazar = category === 'bazar';
        const units = ['kg','g','L','ml','pcs'];
        document.getElementById('modal-title').textContent = 'Edit Expense';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group"><label>Item name</label><input type="text" id="edit-bz-name" data-name-list="bz-item-name-list" value="${this.esc(name)}"></div>
            ${isBazar ? `<div class="form-group"><label>Quantity (optional)</label><div style="display:flex;gap:8px"><input type="number" min="0" step="any" id="edit-bz-qty" value="${this.esc(qty)}" placeholder="e.g. 1 / 1.5" style="flex:1"><select id="edit-bz-unit" style="max-width:100px">${units.map(u => `<option value="${u}" ${u === unit ? 'selected' : ''}>${u}</option>`).join('')}<option value="" ${!unit ? 'selected' : ''}>-</option></select></div></div>` : ''}
            <div class="form-group"><label>Paid by</label><select id="edit-bz-member">${missingOpt}${names.map(n => `<option value="${n}" ${n === currentName ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
            <div class="form-group"><label>Date</label>
                <div class="aam-select" style="cursor:pointer" onclick="App.editBzPickDate()">
                    <span class="aam-date-icon"><span class="material-icons-round">calendar_today</span></span>
                    <span id="edit-bz-date-text">${this._fmtLongDate(dateVal)}</span>
                    <span class="material-icons-round">expand_more</span>
                </div>
                <input type="date" id="edit-bz-date" value="${dateVal}" style="display:none">
            </div>
            <div class="form-group"><label>Expense (৳)</label><input type="number" id="edit-bz-cost" value="${cost}"></div>
            <div class="form-group"><label>Type</label><select id="edit-bz-category"><option value="bazar" ${isBazar?'selected':''}>Meal</option><option value="utility" ${!isBazar?'selected':''}>Rent, Utilities & Others</option></select></div>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-btns">
                <button class="btn-modal-cancel" onclick="App.closeModal()">Cancel</button>
                <button class="btn-modal-add" onclick="App.saveBazarEdit('${key}','${category}')">Save</button>
            </div>`;
        this.openModal();
    },

    async saveBazarEdit(key, category) {
        if (!this.checkPerm('bazarEntry')) return;
        const name = this._bzFixName(document.getElementById('edit-bz-name').value);
        const cost = parseFloat(document.getElementById('edit-bz-cost').value) || 0;
        const memberName = document.getElementById('edit-bz-member').value;
        const date = document.getElementById('edit-bz-date').value;
        const newCategory = document.getElementById('edit-bz-category').value;
        const qtyEl = document.getElementById('edit-bz-qty');
        const unitEl = document.getElementById('edit-bz-unit');
        const qty = qtyEl ? qtyEl.value.trim() : '';
        const unit = unitEl ? unitEl.value : '';
        if (!name) { this.toast('Enter name', 'error'); return; }
        if (cost <= 0) { this.toast('Enter cost', 'error'); return; }
        const memberId = memberName;
        const userName = this.currentUser?.displayName || 'Unknown';
        const editData = { name, qty, unit, cost, memberId, date, category: newCategory, editedBy: userName, editedAt: Date.now() };
        const orig = this._editBzOriginal || null;
        this._editBzOriginal = null;
        const prev = orig || {};
        const prevCat = prev.category ?? category ?? 'bazar';
        const prevCost = parseFloat(prev.cost) || 0;
        const changed = !!orig && (
            String(prev.name || '') !== String(name) ||
            Math.round(prevCost * 100) !== Math.round(cost * 100) ||
            String(prev.memberId || '') !== String(memberId) ||
            String(prev.date || '') !== String(date) ||
            String(prevCat || '') !== String(newCategory)
        );
        const logEdit = () => {
            if (!changed) return;
            this._saveWrite(`messes/${this.messId}/costHistory`, {
                action: 'edited', itemKey: key, name,
                category: newCategory, cost, previousCost: prevCost,
                before: { name: prev.name || '', cost: prevCost, memberId: prev.memberId || '', date: prev.date || '', category: prevCat },
                after: { name, cost, memberId, date, category: newCategory },
                date, memberId, user: userName, createdAt: Date.now()
            }, 'push');
        };
        if (this._editPendingWrite(key, editData)) {
            logEdit();
            this.closeModal();
            this._cacheClearAll();
            this.loadBazarList();
            this.toast('Updated!', 'success');
            return;
        }
        await this._saveWrite(`messes/${this.messId}/bazarItems/${key}`, editData, 'update');
        logEdit();
        this.closeModal();
        this._cacheClearAll();
        this.loadBazarList();
        this.toast('Updated!', 'success');
    },

    async loadManagerMoney() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const month = sm.key;
        document.getElementById('abalance-month').textContent = this.fmtMonth(sm.date);
        if (!this._depFilter) this._depFilter = 'meal';
        const filterBtns = document.querySelectorAll('#abalance-filters .abazar-filter-btn');
        filterBtns.forEach(b => b.classList.toggle('active', b.dataset.filter === this._depFilter));
        const div = document.getElementById('abalance-list');
        div.innerHTML = '<p class="empty-state">Loading...</p>';
        try {
            const [depData, members] = await Promise.all([
                this._dbGet(`messes/${this.messId}/deposits`, 'deposits'),
                this._dbGet(`messes/${this.messId}/members`, 'members')
            ]);
            this._applyPending(`messes/${this.messId}/deposits`, depData);
            this._allDeps = Object.entries(depData)
                .filter(([, v]) => v.date && v.date.startsWith(month))
                .sort((a, b) => (b[1].date || '').localeCompare(a[1].date || '') || (b[1].createdAt || 0) - (a[1].createdAt || 0));
            this._depMembers = members;
            if (!this._depMemberFilter) this._depMemberFilter = '';
            if (!this._depSort) this._depSort = 'newest';
            if (!this._depView) this._depView = 'date';
            this._buildDepDropdown();
            this._syncDepToolbar();
            this.renderDeposits();
        } catch (e) { console.error('loadManagerMoney error:', e); div.innerHTML = '<p class="empty-state">Error loading</p>'; }
    },

    filterDeposits(filter) {
        this._depFilter = filter;
        document.querySelectorAll('#abalance-filters .abazar-filter-btn').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
        this.renderDeposits();
    },

    _buildDepDropdown() {
        const members = this._depMembers || {};
        const memberNames = Object.entries(members)
            .filter(([id]) => id.startsWith('member_'))
            .map(([, m]) => m.name).filter(Boolean);
        const nameSet = new Set(memberNames);
        const extra = new Set();
        (this._allDeps || []).forEach(([, v]) => {
            if (!v) return;
            const mName = ((members[v.memberId] || {}).name || v.memberId || '').trim();
            if (mName && mName !== 'Manager' && !nameSet.has(mName)) extra.add(mName);
        });
        const allNames = memberNames.concat([...extra]).sort((a, b) => a.localeCompare(b));
        const memberFilter = this._depMemberFilter || '';
        const dd = document.getElementById('abalance-member-dropdown');
        if (!dd) return;
        let ddHtml = `<button class="abazar-member-dropdown-item${!memberFilter ? ' active' : ''}" data-member="" onclick="App.filterDepositMember('')">No Filter</button>`;
        allNames.forEach(n => { ddHtml += `<button class="abazar-member-dropdown-item${memberFilter === n ? ' active' : ''}" data-member="${this.esc(n)}" onclick="App.filterDepositMember('${this.esc(n)}')">${this.esc(n)}</button>`; });
        dd.innerHTML = ddHtml;
        const label = document.getElementById('abalance-member-label');
        if (label) label.textContent = memberFilter || 'No Filter';
    },

    toggleDepDropdown() {
        const dd = document.getElementById('abalance-member-dropdown');
        this._closeFilterDropdowns('abalance-member-dropdown');
        if (dd) dd.classList.toggle('open');
    },

    filterDepositMember(name) {
        this._depMemberFilter = name || '';
        const label = document.getElementById('abalance-member-label');
        if (label) label.textContent = name || 'No Filter';
        const dd = document.getElementById('abalance-member-dropdown');
        if (dd) dd.classList.remove('open');
        document.querySelectorAll('#abalance-member-dropdown .abazar-member-dropdown-item').forEach(b => b.classList.toggle('active', (b.dataset.member || '') === (name || '')));
        this.renderDeposits();
    },

    _depDetailHtml(i, members) {
        return `<div class="abazar-item-detail" style="display:none">
            <div class="abazar-item-detail-info">
                <span class="abazar-detail-dot green"></span>
                <span>Added by: <strong>${this.esc(i.addedBy || 'Unknown')}</strong></span>
                ${i.createdAt ? `<span> · ${new Date(i.createdAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>
            <div class="abazar-item-detail-row">${this.esc((members[i.memberId]||{}).name || i.memberId || '-')} — ৳${this.fmtNum(parseFloat(i.amount)||0)}</div>
            ${i.editedBy ? `<div class="abazar-item-detail-info">
                <span class="abazar-detail-dot orange"></span>
                <span>Edited by: <strong>${this.esc(i.editedBy)}</strong></span>
                ${i.editedAt ? `<span> · ${new Date(i.editedAt).toLocaleString('en',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true})}</span>` : ''}
            </div>` : ''}
            <div class="abazar-item-detail-btns">
                <button class="abazar-btn-delete" onclick="event.stopPropagation();App.deleteDeposit('${i.key}')"><span class="material-icons-round">delete</span> Delete</button>
                <button class="abazar-btn-edit" onclick="event.stopPropagation();App.editDeposit('${i.key}','${i.memberId||''}',${parseFloat(i.amount)||0},'${i.category||'meal'}','${i.date||''}')"><span class="material-icons-round">edit</span> Edit</button>
            </div>
        </div>`;
    },

    _depFlatHtml(objs, members) {
        return `<div class="abazar-flat-list">${objs.map(i => {
            const d = new Date((i.date || '').slice(0, 10) + 'T00:00:00');
            const dateStr = isNaN(d) ? '' : `${d.getDate()} ${this.shortMon(d)}, ${d.getFullYear()}`;
            const name = (members[i.memberId] || {}).name || i.memberId || '-';
            return `<div class="abazar-flat-item">
                <div class="abazar-flat-head" onclick="App.toggleBazarItem(this)">
                    <div class="abazar-flat-info">
                        <h4>${this.esc(name)}</h4>
                        <p>${dateStr}</p>
                        ${this._flatAddedMeta(i)}
                    </div>
                    <span class="abazar-flat-amount">৳${this.fmtNum(parseFloat(i.amount)||0)} <span class="material-icons-round">expand_more</span></span>
                </div>
                ${this._depDetailHtml(i, members)}
            </div>`;
        }).join('')}</div>`;
    },

    renderDeposits() {
        const filter = this._depFilter || 'meal';
        let deps = filter === 'all' ? (this._allDeps || []) : (this._allDeps || []).filter(([, v]) => (v.category || 'meal') === filter);
        const members = this._depMembers || {};
        const depMemberFilter = this._depMemberFilter || '';
        if (depMemberFilter) {
            deps = deps.filter(([, v]) => {
                const mName = ((members[v.memberId] || {}).name || v.memberId || '').trim();
                return mName === depMemberFilter;
            });
        }
        const total = deps.reduce((s, [, v]) => s + (parseFloat(v.amount) || 0), 0);
        const totalEl = document.getElementById('abalance-filter-total');
        if (totalEl) totalEl.textContent = deps.length ? '৳ ' + this.fmtNum(total) : '';
        const div = document.getElementById('abalance-list');
        if (!deps.length) { div.innerHTML = '<p class="empty-state">No deposits this month</p>'; return; }
        const objs = deps.map(([k, v]) => ({ key: k, ...v }));
        const sort = this._depSort || 'newest';
        const view = this._depView || 'date';
        if (view === 'list') { div.innerHTML = this._depFlatHtml(this._sortEntries(objs, sort, 'amount'), members); return; }
        const grouped = {};
        objs.forEach(i => {
            const day = i.date.slice(0, 10);
            (grouped[day] = grouped[day] || []).push(i);
        });
        let dayEntries = Object.entries(grouped);
        if (sort === 'oldest') dayEntries.sort((a, b) => a[0].localeCompare(b[0]));
        let html = '';
        dayEntries.forEach(([day, dayDeps0], dayIdx) => {
            const dayDeps = this._sortEntries(dayDeps0, sort, 'amount');
            const d = new Date(day + 'T00:00:00');
            const dayTotal = dayDeps.reduce((s, i) => s + (parseFloat(i.amount) || 0), 0);
            const expanded = dayIdx === 0;
            html += `<div class="abazar-day-card">
                <div class="abazar-day-head${expanded ? ' expanded' : ''}" onclick="App.toggleDayCard(this)">
                    <div class="abazar-day-info"><h3>${d.getDate()} ${this.shortMon(d)}, ${d.toLocaleDateString('en',{weekday:'long'})}</h3><p>${dayDeps.length} entr${dayDeps.length>1?'ies':'y'}</p></div>
                    <span class="abazar-day-total">৳${this.fmtNum(dayTotal)}</span>
                    <span class="material-icons-round">expand_more</span>
                </div>
                <div class="abazar-day-items abazar-dep-grid" style="${expanded?'':'display:none'}">
                    <div class="abazar-day-items-head abazar-dep-grid"><span>DEPOSITED BY</span><span>AMOUNT</span></div>
                    ${dayDeps.map(i => `<div class="abazar-item-row abazar-dep-grid" onclick="App.toggleBazarItem(this)">
                        <span class="abazar-item-name">${this.esc((members[i.memberId]||{}).name || i.memberId || '-')}</span>
                        <span class="abazar-item-cost">৳${this.fmtNum(parseFloat(i.amount)||0)} <span class="material-icons-round">expand_more</span></span>
                    </div>
                    ${this._depDetailHtml(i, members)}`).join('')}
                </div>
            </div>`;
        });
        div.innerHTML = html;
    },

    toggleDayCard(head) {
        head.classList.toggle('expanded');
        const items = head.nextElementSibling;
        if (items) items.style.display = items.style.display === 'none' ? '' : 'none';
    },

    async deleteDeposit(key) {
        if (!this.messId) return;
        if (!this.checkPerm('moneyManage')) return;
        if (!confirm('Delete this deposit?')) return;
        if (this._dropPendingWrite(key)) {
            this._cacheClearAll();
            this.loadManagerMoney();
            this.toast('Deleted!', 'success');
            return;
        }
        const snap = this._offline() ? { val: () => null } : await db.ref(`messes/${this.messId}/deposits/${key}`).once('value');
        const item = snap.val();
        if (item) {
            const userName = this.currentUser?.displayName || 'Unknown';
            await this._saveWrite(`messes/${this.messId}/depTrash`, { ...item, deletedBy: userName, deletedAt: Date.now() }, 'push');
        }
        await this._saveWrite(`messes/${this.messId}/deposits/${key}`, null, 'remove');
        this._cacheClearAll();
        this.loadManagerMoney();
        this.toast('Deleted!', 'success');
    },

    editDeposit(key, memberId, amount, category, date) {
        if (!this.checkPerm('moneyManage')) return;
        const members = this._depMembers || {};
        const currentName = memberId || Object.values(members)[0]?.name || '';
        const names = Object.entries(members).filter(([id]) => id.startsWith('member_')).map(([, m]) => m.name || 'Unknown');
        const missingOpt = (currentName && !names.includes(currentName)) ? `<option value="${this.esc(currentName)}" selected disabled>${this.esc(currentName)} (deleted)</option>` : '';
        const dateVal = date || new Date().toISOString().slice(0,10);
        this._editDepOriginal = { memberId: currentName, amount: parseFloat(amount) || 0, category: category || 'meal', date: dateVal };
        document.getElementById('modal-title').textContent = 'Edit Deposit';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group"><label>Deposited by</label><select id="edit-dep-member">${missingOpt}${names.map(n => `<option value="${n}" ${n === currentName ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
            <div class="form-group"><label>Date</label>
                <div class="aam-select" style="cursor:pointer" onclick="App.editDepPickDate()">
                    <span class="aam-date-icon"><span class="material-icons-round">calendar_today</span></span>
                    <span id="edit-dep-date-text">${this._fmtLongDate(dateVal)}</span>
                    <span class="material-icons-round">expand_more</span>
                </div>
                <input type="date" id="edit-dep-date" value="${dateVal}" style="display:none">
            </div>
            <div class="form-group"><label>Amount (৳)</label><input type="number" id="edit-dep-amount" value="${amount}"></div>
            <div class="form-group"><label>Category</label><select id="edit-dep-cat"><option value="meal" ${category==='meal'?'selected':''}>Meal</option><option value="utility" ${category==='utility'?'selected':''}>Utility</option></select></div>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-btns">
                <button class="btn-modal-cancel" onclick="App.closeModal()">Cancel</button>
                <button class="btn-modal-add" onclick="App.saveDepositEdit('${key}')">Save</button>
            </div>`;
        this.openModal();
    },

    async saveDepositEdit(key) {
        if (!this.checkPerm('moneyManage')) return;
        const memberName = document.getElementById('edit-dep-member').value;
        const amount = parseFloat(document.getElementById('edit-dep-amount').value) || 0;
        const category = document.getElementById('edit-dep-cat').value;
        const date = document.getElementById('edit-dep-date').value;
        if (amount === 0) { this.toast('Enter amount', 'error'); return; } // negatives allowed (adjustment entries)
        const userName = this.currentUser?.displayName || 'Unknown';
        const editData = { memberId: memberName, amount, category, date, editedBy: userName, editedAt: Date.now() };
        const orig = this._editDepOriginal || null;
        this._editDepOriginal = null;
        const prev = orig || {};
        const prevAmount = parseFloat(prev.amount) || 0;
        const changed = !!orig && (
            String(prev.memberId || '') !== String(memberName) ||
            Math.round(prevAmount * 100) !== Math.round(amount * 100) ||
            String(prev.category || '') !== String(category) ||
            String(prev.date || '') !== String(date)
        );
        const logEdit = () => {
            if (!changed) return;
            this._saveWrite(`messes/${this.messId}/depHistory`, {
                action: 'edited', memberId: memberName, amount, previousAmount: prevAmount,
                before: { memberId: prev.memberId || '', amount: prevAmount, category: prev.category || 'meal', date: prev.date || '' },
                after: { memberId: memberName, amount, category, date },
                category, date, user: userName, createdAt: Date.now()
            }, 'push');
        };
        if (this._editPendingWrite(key, editData)) {
            logEdit();
            this.closeModal();
            this._cacheClearAll();
            this.loadManagerMoney();
            this.toast('Updated!', 'success');
            return;
        }
        await this._saveWrite(`messes/${this.messId}/deposits/${key}`, editData, 'update');
        logEdit();
        this.closeModal();
        this._cacheClearAll();
        this.loadManagerMoney();
        this.toast('Updated!', 'success');
    },

    async loadAddCost() {
        if (!this.messId) return;
        if (!this.checkPerm('bazarEntry')) { this.navigate('bazaar'); return; }
        // Cached members keep the form usable while offline.
        const members = await this._dbGet(`messes/${this.messId}/members`, 'members');
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
        const names = [...new Set(mids.map(id => members[id]?.name || 'Unknown'))].sort((a, b) => a.localeCompare(b));
        const now = new Date();
        const dateStr = `${now.getDate()} ${now.toLocaleDateString('en-US',{month:'long'})}, ${now.getFullYear()}`;
        this._bzMembers = names;
        this._bzDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        this._bzItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];
        this._bzMoneyBy = 'Manager';
        this._bzUtilMoneyBy = 'Manager';
        this._bzDoneBy = '';
        this._bzTab = 'bazar';
        this._bzUtilType = '';
        this._bzUtilAmount = '';
        this._bzUtilSelected = names.slice();
        this._bzItemNameSuggestions();
        this._bzUtilShares = {};
        document.getElementById('addcost-body').innerHTML = `
            <div class="bz-tabs" style="padding:0 0 8px">
                <button class="bz-tab active" data-tab="bazar" onclick="App.bzSwitchTab('bazar')"><span class="material-icons-round">restaurant</span> Meal</button>
                <button class="bz-tab" data-tab="utility" onclick="App.bzSwitchTab('utility')"><span class="material-icons-round">lightbulb</span> Rent, Utilities & Others</button>
                <span id="bz-header-total" style="margin-left:auto;font-size:16px;font-weight:700;color:var(--primary)">৳ 0</span>
            </div>
            <div class="dep-label" data-lang-key="ae_select_date">Select expense date</div>
            <div class="dep-date" style="cursor:pointer" onclick="App.bzPickDate()"><span class="material-icons-round">calendar_month</span> <span id="bz-date-text">${dateStr}</span><span class="material-icons-round" style="margin-left:auto;font-size:18px;color:#999">expand_more</span></div>
            <div id="bz-bazar-section">
                <div class="dep-label">Paid by:</div>
                <div class="dep-chips" id="bz-money-chips">
                    <button class="dep-chip active" data-name="Manager" onclick="App.bzPickMoney(this)">Manager</button>
                    ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.bzPickMoney(this)">${n}</button>`).join('')}
                </div>
                <div class="dep-label">Done by:</div>
                <div class="dep-chips" id="bz-done-chips">
                    ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.bzPickDone(this)">${n}</button>`).join('')}
                </div>
                <div id="bz-item-rows">
                    <div class="bz-item-row">
                        <div class="bz-input-wrap"><span class="material-icons-round">shopping_bag</span><input class="bz-input" data-name-list="bz-item-name-list" placeholder="Item name" oninput="App.bzUpdateItem(0,'name',this.value)"></div>
                        ${this.bzQtyRowHtml(0)}
                        <div class="bz-input-wrap bz-cost-wrap"><input class="bz-input" type="number" placeholder="Cost" oninput="App.bzUpdateItem(0,'cost',this.value)"></div>
                    </div>
                </div>
                <div class="bz-add-row">
                    <button class="bz-add-more" onclick="App.bzOpenFromText()"><span class="material-icons-round">note_add</span> <span data-lang-key="ae_add_from_text">Add from Text</span></button>
                    <button class="bz-add-more" onclick="App.bzAddItemRow()"><span class="material-icons-round">add</span> Add another item</button>
                </div>
                <p class="bz-hint">Add each item on its own line. The Analysis page can then show which items cost you the most.</p>
            </div>
            <div id="bz-utility-section" style="display:none">
                <div class="dep-label">Type:</div>
                <div class="dep-chips" id="bz-type-chips">
                    ${['বাসা ভাড়া','বিদ্যুৎ বিল','ইন্টারনেট বিল','খালার বিল','ময়লার বিল','হ্যান্ডওয়াশ'].map(t => `<button class="dep-chip" data-type="${t}" onclick="App.bzPickType(this)">${t}</button>`).join('')}
                    <button class="dep-chip" onclick="App.bzAddType()"><span class="material-icons-round" style="font-size:16px">add</span> Others</button>
                </div>
                <div id="bz-util-other-wrap" class="dep-input-wrap" style="display:none;margin:6px 0">
                    <input class="bz-input" id="bz-util-other-input" data-name-list="bz-util-name-list" placeholder="Other type name" onkeydown="if(event.key==='Enter'){event.preventDefault();App.bzAddTypeSave()}" onchange="App.bzAddTypeSave()">
                </div>
                <div class="dep-input-wrap" style="margin:6px 0"><span style="font-size:20px;font-weight:700">৳</span><input class="bz-input" type="number" placeholder="Total bill amount" oninput="App.bzUtilAmountChanged(this)"></div>
                <div class="dep-label">Expense from:</div>
                <div class="bz-util-money-wrap"><select id="bz-util-money-by" class="bz-util-money-select" onchange="App._bzUtilMoneyBy=this.value">
                    <option value="Manager" selected>Manager</option>
                    ${names.map(n => `<option value="${n}">${n}</option>`).join('')}
                </select><span class="material-icons-round">expand_more</span></div>
                <div class="dep-label" style="margin-top:6px">Divided to:</div>
                <div class="bz-util-members">
                    <div class="bz-util-selectall" onclick="App.bzToggleAll(this)">
                        <input type="checkbox" checked id="bz-selectall-cb" onchange="App.bzToggleAllCb(this)">
                        <span>Select all</span>
                        <span class="bz-util-count" id="bz-util-count">${names.length}/${names.length} selected</span>
                        <button type="button" class="bz-select-caret" onclick="event.stopPropagation();App.bzToggleList(this)"><span class="material-icons-round">expand_more</span></button>
                    </div>
                    <div class="bz-util-members-list" style="display:none">
                        ${names.map(n => `<label class="bz-util-member"><input type="checkbox" checked data-member="${this.esc(n)}" onchange="App.bzUpdateUtilCount(this)"><span class="bz-util-member-name">${this.esc(n)}</span><input class="bz-util-share-input" type="number" inputmode="decimal" min="0" step="any" data-member="${this.esc(n)}" placeholder="0" aria-label="${this.esc(n)} amount" oninput="App.bzUtilShareInput(this)"></label>`).join('')}
                    </div>
                </div>
            </div>`;
        this.applyLanguage();
        this._bzSyncUtilShares();
    },

    async bzSavePage() {
        let result = false;
        try {
            result = await this.bzSave();
        } catch (e) {
            // Never leave the member stuck on the form: a write that failed
            // was already queued by _dbWrite and will sync later.
            console.error('bzSavePage error:', e);
            this.closeModal();
            this._cacheClearAll();
            this.toast('Saved offline. Syncs when online', 'info');
            result = true;
        }
        if (result === false) return;
        this.loadBazarList();
        this.navigate('bazaar');
    },

    async loadAddDeposit() {
        if (!this.messId) return;
        if (!this.checkPerm('moneyManage')) { this.navigate('balance'); return; }
        const members = await this._cachedMembers();
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
        const names = [...new Set(mids.map(id => members[id]?.name || 'Unknown'))].sort((a, b) => a.localeCompare(b));
        const now = new Date();
        const dateStr = `${now.getDate()} ${now.toLocaleDateString('en-US',{month:'long'})}, ${now.getFullYear()}`;

        this._bzMembers = names;
        this._bzDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        this._bzItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];
        this._bzMoneyBy = 'Manager';
        this._bzUtilMoneyBy = 'Manager';
        this._bzDoneBy = '';
        this._bzTab = 'bazar';
        this._bzUtilType = '';
        this._bzUtilAmount = '';
        this._bzUtilSelected = names.slice();
        this._bzItemNameSuggestions();

        document.getElementById('modal-title').textContent = 'Add Expense';
        document.getElementById('modal-body').innerHTML = `
            <div class="bz-tabs" style="padding:0 0 12px">
                <button class="bz-tab active" data-tab="bazar" onclick="App.bzSwitchTab('bazar')"><span class="material-icons-round">restaurant</span> Meal</button>
                <button class="bz-tab" data-tab="utility" onclick="App.bzSwitchTab('utility')"><span class="material-icons-round">lightbulb</span> Rent, Utilities & Others</button>
                <span id="bz-header-total" style="margin-left:auto;font-size:16px;font-weight:700;color:var(--primary)">৳ 0</span>
            </div>
            <div class="dep-label" data-lang-key="ae_select_date">Select expense date</div>
            <div class="dep-date" style="cursor:pointer" onclick="App.bzPickDate()"><span class="material-icons-round">calendar_month</span> <span id="bz-date-text">${dateStr}</span><span class="material-icons-round" style="margin-left:auto;font-size:18px;color:#999">expand_more</span></div>
            <div id="bz-bazar-section">
                <div class="dep-label">Paid by:</div>
                <div class="dep-chips" id="bz-money-chips">
                    <button class="dep-chip active" data-name="Manager" onclick="App.bzPickMoney(this)">Manager</button>
                    ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.bzPickMoney(this)">${n}</button>`).join('')}
                </div>
                <div class="dep-label">Done by:</div>
                <div class="dep-chips" id="bz-done-chips">
                    ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.bzPickDone(this)">${n}</button>`).join('')}
                </div>
                <div id="bz-item-rows">
                    <div class="bz-item-row">
                        <div class="bz-input-wrap"><span class="material-icons-round">shopping_bag</span><input class="bz-input" data-name-list="bz-item-name-list" placeholder="Item name" oninput="App.bzUpdateItem(0,'name',this.value)"></div>
                        ${this.bzQtyRowHtml(0)}
                        <div class="bz-input-wrap bz-cost-wrap"><input class="bz-input" type="number" placeholder="Cost" oninput="App.bzUpdateItem(0,'cost',this.value)"></div>
                    </div>
                </div>
                <div class="bz-add-row">
                    <button class="bz-add-more" onclick="App.bzOpenFromText()"><span class="material-icons-round">note_add</span> <span data-lang-key="ae_add_from_text">Add from Text</span></button>
                    <button class="bz-add-more" onclick="App.bzAddItemRow()"><span class="material-icons-round">add</span> Add another item</button>
                </div>
                <p class="bz-hint">Add each item on its own line. The Analysis page can then show which items cost you the most.</p>
            </div>
            <div id="bz-utility-section" style="display:none">
                <div class="dep-label">Type:</div>
                <div class="dep-chips" id="bz-type-chips">
                    ${['বাসা ভাড়া','বিদ্যুৎ বিল','ইন্টারনেট বিল','খালার বিল','ময়লার বিল','হ্যান্ডওয়াশ'].map(t => `<button class="dep-chip" data-type="${t}" onclick="App.bzPickType(this)">${t}</button>`).join('')}
                    <button class="dep-chip" onclick="App.bzAddType()"><span class="material-icons-round" style="font-size:16px">add</span> Others</button>
                </div>
                <div id="bz-util-other-wrap" class="dep-input-wrap" style="display:none;margin:6px 0">
                    <input class="bz-input" id="bz-util-other-input" data-name-list="bz-util-name-list" placeholder="Other type name" onkeydown="if(event.key==='Enter'){event.preventDefault();App.bzAddTypeSave()}" onchange="App.bzAddTypeSave()">
                </div>
                <div class="dep-input-wrap" style="margin:6px 0"><span style="font-size:20px;font-weight:700">৳</span><input class="bz-input" type="number" placeholder="Total bill amount" oninput="App._bzUtilAmount=this.value;App.bzRenderFooter()"></div>
                <div class="dep-label">Expense from:</div>
                <div class="bz-util-money-wrap"><select id="bz-util-money-by" class="bz-util-money-select" onchange="App._bzUtilMoneyBy=this.value">
                    <option value="Manager" selected>Manager</option>
                    ${names.map(n => `<option value="${n}">${n}</option>`).join('')}
                </select><span class="material-icons-round">expand_more</span></div>
                <div class="dep-label" style="margin-top:6px">Divided to:</div>
                <div class="bz-util-members">
                    <div class="bz-util-selectall" onclick="App.bzToggleAll(this)">
                        <input type="checkbox" checked id="bz-selectall-cb" onchange="App.bzToggleAllCb(this)">
                        <span>Select all</span>
                        <span class="bz-util-count" id="bz-util-count">${names.length}/${names.length} selected</span>
                        <button type="button" class="bz-select-caret" onclick="event.stopPropagation();App.bzToggleList(this)"><span class="material-icons-round">expand_more</span></button>
                    </div>
                    <div class="bz-util-members-list" style="display:none">
                        ${names.map(n => `<label class="bz-util-member"><input type="checkbox" checked data-member="${n}" onchange="App.bzUpdateUtilCount(this)"><span>${n}</span></label>`).join('')}
                    </div>
                </div>
            </div>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-row">
                <span class="dep-footer-hint" id="bz-footer-left">Paid by: Manager  total</span>
                <span class="dep-footer-total" id="bz-footer-total">৳ 0</span>
            </div>
            <div class="dep-footer-btns">
                <button class="btn-modal-add" onclick="App.bzSave()">Add</button>
            </div>`;
        this.applyLanguage();
        this.openModal();
    },

    bzSwitchTab(tab) {
        this._bzTab = tab;
        document.querySelectorAll('.bz-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
        document.getElementById('bz-bazar-section').style.display = tab === 'bazar' ? '' : 'none';
        document.getElementById('bz-utility-section').style.display = tab === 'utility' ? '' : 'none';
        const footer = document.querySelector('#page-addcost .aam-footer');
        if (footer) footer.classList.toggle('util-list-open', tab === 'utility' && this._bzUtilListIsOpen());
        this.bzRenderFooter();
    },

    bzPickMoney(el) {
        document.querySelectorAll('#bz-money-chips .dep-chip').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        this._bzMoneyBy = el.dataset.name;
        this.bzRenderFooter();
    },

    bzPickDone(el) {
        document.querySelectorAll('#bz-done-chips .dep-chip').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        this._bzDoneBy = el.dataset.name;
        this.bzRenderFooter();
    },

    bzAddType() {
        const wrap = document.getElementById('bz-util-other-wrap');
        const inp = document.getElementById('bz-util-other-input');
        if (!wrap || !inp) return;
        wrap.style.display = '';
        inp.focus();
    },

    bzAddTypeSave() {
        const inp = document.getElementById('bz-util-other-input');
        if (!inp) return;
        const name = (inp.value || '').trim();
        if (!name) { inp.focus(); return; }
        const chips = document.getElementById('bz-type-chips');
        let btn = Array.from(chips.querySelectorAll('.dep-chip')).find(c => c.dataset.type === name);
        if (!btn) {
            btn = document.createElement('button');
            btn.className = 'dep-chip';
            btn.dataset.type = name;
            btn.onclick = () => this.bzPickType(btn);
            btn.textContent = name;
            chips.insertBefore(btn, chips.lastElementChild);
        }
        inp.value = '';
        const wrap = document.getElementById('bz-util-other-wrap');
        if (wrap) wrap.style.display = 'none';
        this.bzPickType(btn);
    },

    bzPickType(el) {
        document.querySelectorAll('#bz-type-chips .dep-chip').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        this._bzUtilType = el.dataset.type;
    },

    bzDisplayName(v) {
        let name = (v.name || '-').trim() || '-';
        if (v._specialTag) name += ' (Special)';
        const qty = (v.qty || '').toString().trim();
        const unit = (v.unit || '').toString().trim();
        if (qty && unit) return `${name} ${qty}${unit}`;
        if (qty) return `${name} ${qty}`;
        return name;
    },

    bzQtyRowHtml(idx) {
        const cur = (this._bzItems[idx] && this._bzItems[idx].unit) ?? 'kg';
        const units = ['', 'kg', 'g', 'L', 'ml', 'pcs'];
        const opts = units.map(u => `<button type="button" class="bz-unit-opt${u === cur ? ' active' : ''}" data-unit="${u}" onclick="App.bzPickUnit(${idx},'${u}')">${u || '-'}</button>`).join('');
        return `<div class="bz-qty-wrap"><input class="bz-input bz-qty-input" type="number" min="0" step="any" placeholder="Qty" value="${this.esc(String((this._bzItems[idx] && this._bzItems[idx].qty) || ''))}" oninput="App.bzUpdateItem(${idx},'qty',this.value)"><div class="bz-unit-picker"><button type="button" class="bz-unit-btn" id="bz-unit-btn-${idx}" onclick="App.bzToggleUnit(${idx})">${this.esc(cur || '-')}<span class="material-icons-round">expand_more</span></button><div class="bz-unit-menu" id="bz-unit-menu-${idx}" style="display:none">${opts}</div></div></div>`;
    },

    bzToggleUnit(idx) {
        const menu = document.getElementById(`bz-unit-menu-${idx}`);
        const btn = document.getElementById(`bz-unit-btn-${idx}`);
        if (!menu || !btn) return;
        const isOpen = menu.style.display !== 'none';
        const closeMenus = () => document.querySelectorAll('.bz-unit-menu').forEach(m => m.style.display = 'none');
        closeMenus();
        if (!isOpen) {
            menu.style.display = 'flex';
            menu.style.position = 'fixed';
            menu.style.right = 'auto';
            menu.style.bottom = 'auto';
            menu.style.zIndex = '500';
            const r = btn.getBoundingClientRect();
            const menuW = menu.offsetWidth || 80;
            const menuH = menu.offsetHeight || 160;
            const openUp = (window.innerHeight - r.bottom) < (menuH + 8) && r.top > (menuH + 8);
            menu.style.top = (openUp ? Math.max(8, r.top - menuH - 4) : (r.bottom + 4)) + 'px';
            menu.style.left = Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8)) + 'px';
        }
        this._ensureUnitMenuCloser();
    },

    bzPickUnit(idx, unit) {
        if (this._bzItems[idx]) this._bzItems[idx].unit = unit;
        const btn = document.getElementById(`bz-unit-btn-${idx}`);
        if (btn) btn.innerHTML = `${this.esc(unit || '-')}<span class="material-icons-round">expand_more</span>`;
        const menu = document.getElementById(`bz-unit-menu-${idx}`);
        if (menu) {
            menu.style.display = 'none';
            menu.querySelectorAll('.bz-unit-opt').forEach(o => o.classList.toggle('active', (o.dataset.unit || '') === (unit || '')));
        }
    },

    bzUpdateItem(idx, field, val) { this._bzItems[idx][field] = val; this.bzRenderFooter(); },


    /* Corrections for old item names. The corrected name is used in the
       list and when an item is saved, so the old name is listed only once. */
    _bzNameAlias: {
        'আদা-রসুন': 'রসুন',
        'ভিম': 'ভিম বার',
        'ভাড়া': 'রিকশা ভাড়া',
        'কপি': 'ফুলকপি',
        'ধনিয়া': 'ধনিয়ার পাতা',
        'ধনিয়া পাতা': 'ধনিয়ার পাতা',
        'মরিচ': 'কাঁচা মরিচ',
        'মসলা': 'গরম মসলা',
        'সিম': 'শিম',
        'হলুদ': 'হলুদের গুঁড়া'
    },
    _bzFixName(n) {
        const s = String(n || '').normalize('NFC').trim();
        if (!s) return s;
        const k = s.toLowerCase();
        const map = this._bzNameAlias || {};
        for (const from of Object.keys(map)) {
            if (from.normalize('NFC').toLowerCase() === k) return map[from].normalize('NFC');
        }
        return s;
    },

    /* Previous item names from this mess, shown under the Item name box
       while typing, so common items do not need to be typed again. */
    async _bzItemNameSuggestions() {
        const meal = [], util = [], seenM = new Set(), seenU = new Set();
        /* The fixed utility chips always show, so they need no suggestion. */
        const utilPresets = new Set(['rent', 'electricity', 'wi-fi', 'cook', 'waste disposal bill', 'বাসা ভাড়া', 'বিদ্যুৎ বিল', 'ইন্টারনেট বিল', 'খালার বিল', 'ময়লার বিল', 'হ্যান্ডওয়াশ']);
        try {
            const data = await this._cachedBazarItems();
            const entries = Object.values(data || {}).filter(e => e && typeof e === 'object')
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            const add = (list, seen, n) => {
                n = this._bzFixName(n);
                const k = n.toLowerCase();
                if (n && !seen.has(k)) { seen.add(k); list.push(n); }
            };
            entries.forEach(e => {
                if (e.category === 'utility') {
                    if (!utilPresets.has(String(e.name || '').normalize('NFC').trim().toLowerCase())) add(util, seenU, e.name);
                } else {
                    if (e.name && e.name !== 'Special Meal') add(meal, seenM, e.name);
                    (Array.isArray(e.items) ? e.items : []).forEach(it => it && add(meal, seenM, it.name));
                }
            });
        } catch (e) {}
        /* A to Z, so the list is easy to scan. */
        const az = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
        meal.sort(az);
        util.sort(az);
        /* Meal items go to the Item name boxes; utility types go to the
           Others box in the Rent, Utilities & Others tab. */
        this._ensureNameList('bz-item-name-list').innerHTML = meal.map(n => `<option value="${this.esc(n)}"></option>`).join('');
        this._ensureNameList('bz-util-name-list').innerHTML = util.map(n => `<option value="${this.esc(n)}"></option>`).join('');
    },

    _ensureNameList(id) {
        let dl = document.getElementById(id);
        if (!dl) {
            dl = document.createElement('datalist');
            dl.id = id;
            document.body.appendChild(dl);
        }
        return dl;
    },

    /* Item-name suggestions show in the same card popup as the filter menus. */
    _nameSuggestEl() {
        let el = document.getElementById('bz-name-suggest');
        if (!el) {
            el = document.createElement('div');
            el.id = 'bz-name-suggest';
            el.className = 'abazar-member-dropdown bz-name-suggest';
            document.body.appendChild(el);
        }
        return el;
    },

    _nameSuggestList(id) {
        const dl = document.getElementById(id);
        if (!dl) return [];
        return [...dl.querySelectorAll('option')].map(o => o.value).filter(Boolean);
    },

    /* English spellings of each item name, so typing in English also shows
       the matching names. */
    _bzNameRoman: {
        'আদা': ['ada', 'adha', 'ginger'],
        'আলু': ['alu', 'aloo'],
        'কচুর লতি': ['kochur loti', 'kochur lati', 'kochu loti'],
        'করলা': ['korola', 'karala', 'karela', 'korolla'],
        'কলা': ['kola', 'kala', 'banana'],
        'কাঁচা মরিচ': ['kacha morich', 'kancha morich', 'kacha marich', 'kancha marich', 'green chili', 'green chilli'],
        'কুমড়া': ['kumra', 'kumro'],
        'গরম মসলা': ['garam masala', 'gorom moshla', 'gorom masala', 'garam moshla', 'garam mosla', 'gorom mosla'],
        'গ্যাস লাইটার': ['gas lighter'],
        'চাল': ['chal', 'chaal', 'rice'],
        'চিচিঙ্গা': ['chichinga', 'chichnga'],
        'জিরার গুঁড়া': ['jirar gura', 'jeerar gura', 'jirar gunda', 'jeerer gura', 'jira gura', 'cumin powder'],
        'টমেটো': ['tomato', 'tometo'],
        'ডাল': ['dal', 'daal', 'dail'],
        'ডিম': ['dim', 'deem', 'egg'],
        'ঢেঁড়স': ['dheros', 'dherosh', 'dharosh', 'dheras', 'bhindi', 'bendi', 'okra'],
        'তেল': ['tel', 'tail', 'oil'],
        'ধনিয়ার গুঁড়া': ['dhoniar gura', 'dhoneer gura', 'dhaniyar gura', 'dhaneer gura', 'dhoniya gura', 'coriander powder'],
        'ধনিয়ার পাতা': ['dhoniar pata', 'dhoneer pata', 'dhaniyar pata', 'dhaneer pata', 'dhoniya pata', 'coriander'],
        'পটোল': ['potol', 'patol'],
        'পেঁপে': ['pepe', 'papaya'],
        'পেঁয়াজ': ['peyaj', 'piyaj', 'piaj', 'pyaj', 'peaj', 'peyaz', 'onion'],
        'ফুলকপি': ['fulkopi', 'phulkopi', 'ful kopi', 'cauliflower'],
        'বরবটি': ['borboti', 'barboti', 'borbati', 'barbati'],
        'বাঁধাকপি': ['bandhakopi', 'badhakopi', 'bandakopi', 'bandha kopi', 'cabbage'],
        'বিরিয়ানির মসলা': ['biriyanir moshla', 'biryani masala', 'biriyani masala', 'biriyanir masala', 'biryani moshla', 'biriyani moshla'],
        'বেগুন': ['begun', 'brinjal', 'eggplant', 'baingan'],
        'ভিম বার': ['vim bar', 'bhim bar', 'vimbar'],
        'মরিচের গুঁড়া': ['moricher gura', 'maricher gura', 'morich gura', 'chili powder', 'chilli powder', 'mirch powder'],
        'মাছ': ['mach', 'maach', 'fish', 'mash'],
        'মাজুনি': ['majuni', 'mazuni'],
        'মিষ্টিকুমড়া': ['mistikumra', 'mishtikumra', 'sweet pumpkin', 'mitha kumra'],
        'মুগ ডাল': ['mug dal', 'moong dal', 'mung dal', 'mug daal'],
        'মুরগি': ['murgi', 'murogi', 'murga', 'chicken'],
        'মুরগির মসলা': ['murgir moshla', 'murgir masala', 'murgir mosla', 'chicken masala'],
        'রসুন': ['rosun', 'roshun', 'rashun', 'roshon', 'garlic'],
        'রিকশা ভাড়া': ['riksha vara', 'rickshaw vara', 'ricksha bhara', 'riksha bhara', 'rickshaw bhara', 'van vara', 'rickshaw'],
        'লবণ': ['lobon', 'labon', 'lona', 'loban', 'salt'],
        'লাউ': ['lau', 'laao'],
        'শসা': ['shosa', 'sosha', 'sosa', 'cucumber', 'khira'],
        'শাক': ['shak', 'shaak', 'sak', 'shakh'],
        'শিম': ['shim', 'seem', 'sim'],
        'শুঁটকি': ['shutki', 'sutki', 'shuki'],
        'হলুদের গুঁড়া': ['holuder gura', 'haldir gura', 'holud gura', 'turmeric powder', 'haldi powder']
    },
    _nameSuggestRomanMatch(name, q) {
        /* Similar letters (ph/f, bh/v, chh/ch) count as the same, so a
           spelling the user knows still finds the name. */
        const mk = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
            .replace(/ph/g, 'f').replace(/bh/g, 'v').replace(/chh/g, 'ch');
        const qn = mk(q);
        if (!qn) return null;
        const key = String(name || '').normalize('NFC').trim();
        /* A new name added to the database is spelled out from Bengali, so it
           can be found by typing in English as well. */
        const list = (this._bzNameRoman || {})[key] || [];
        for (const r of list) {
            if (mk(r).includes(qn)) return r;
        }
        const auto = this._bnToRoman(key);
        if (auto && mk(auto).includes(qn)) return auto;
        return null;
    },

    /* Bengali letters to English letters, so any name can be searched in
       English even when it has no English spelling in the list above. */
    _bnToRoman(s) {
        const C = { 'ক':'k','খ':'kh','গ':'g','ঘ':'gh','ঙ':'ng','চ':'ch','ছ':'chh','জ':'j','ঝ':'jh','ঞ':'n','ট':'t','ঠ':'th','ড':'d','ঢ':'dh','ণ':'n','ত':'t','থ':'th','দ':'d','ধ':'dh','ন':'n','প':'p','ফ':'ph','ব':'b','ভ':'bh','ম':'m','য':'j','র':'r','ল':'l','শ':'sh','ষ':'sh','স':'s','হ':'h','ড়':'r','ঢ়':'rh','য়':'y','ৎ':'t','ং':'ng','ঃ':'h' };
        const V = { 'অ':'o','আ':'a','ই':'i','ঈ':'i','উ':'u','ঊ':'u','ঋ':'ri','এ':'e','ঐ':'oi','ও':'o','ঔ':'ou' };
        const S = { 'া':'a','ি':'i','ী':'i','ু':'u','ূ':'u','ৃ':'ri','ে':'e','ৈ':'oi','ো':'o','ৌ':'ou' };
        const a = String(s || '').normalize('NFC').split('');
        /* The dot under a letter changes its sound: ড় = r, ঢ় = rh, য় = y. */
        const N = { 'ড': 'r', 'ঢ': 'rh', 'য': 'y' };
        let out = '';
        for (let i = 0; i < a.length; i++) {
            const ch = a[i];
            if (ch === 'ঁ' || ch === ' ' || ch === '\u200c' || ch === '\u200d' || ch === '়') continue;
            if (C[ch]) {
                let base = C[ch];
                if (a[i + 1] === '়') { i++; base = N[ch] || base; }
                out += base;
                const n = a[i + 1];
                if (n === '্') { i++; continue; }
                if (n && S[n]) { i++; out += S[n]; continue; }
                if (n && C[n]) out += 'o';
                continue;
            }
            if (S[ch]) { out += S[ch]; continue; }
            if (V[ch]) { out += V[ch]; continue; }
            out += ch;
        }
        return out;
    },

    /* Visible area of the page. The WebView already shrinks it when the phone
       keyboard opens, so the list stops at the keyboard top. */
    _nameSuggestView() {
        const vv = window.visualViewport;
        const viewTop = vv ? vv.offsetTop : 0;
        const viewBottom = vv ? (vv.offsetTop + vv.height) : window.innerHeight;
        return { viewTop, viewBottom };
    },

    /* Move the page so the Item name box sits near the top, then the list
       below it has room down to the keyboard. */
    _nameSuggestMakeRoom(input) {
        if (!input || !document.body.contains(input)) return;
        const { viewTop, viewBottom } = this._nameSuggestView();
        const anchor = input.closest('.bz-input-wrap') || input;
        const box = anchor.getBoundingClientRect();
        const listH = 200;
        /* Skip when the list already fits under the box. */
        if (viewBottom - box.bottom - 14 >= listH) return;
        const wantTop = viewTop + 56;
        if (box.top > wantTop + 8) window.scrollBy(0, box.top - wantTop);
        else if (box.top < viewTop + 8) window.scrollBy(0, box.top - viewTop - 8);
    },

    nameSuggestShow(input) {
        if (!input || !input.dataset || !input.dataset.nameList) return;
        const q = String(input.value || '').trim().toLowerCase();
        /* Show all previous names when the box is selected, then filter as
           the user types. Keep the list A to Z. */
        let list = this._nameSuggestList(input.dataset.nameList);
        /* English letters match the English spellings of the names. */
        const latin = !!q && /^[a-z0-9\s.\-]+$/i.test(q);
        if (q) {
            if (latin) list = list.filter(n => this._nameSuggestRomanMatch(n, q));
            else list = list.filter(n => n.toLowerCase().includes(q));
        }
        list = list.slice().sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        if (!list.length) { this.nameSuggestHide(); return; }
        const el = this._nameSuggestEl();
        el.innerHTML = list.map(n => {
            const rom = latin ? this._nameSuggestRomanMatch(n, q) : null;
            const hint = rom ? ` <span class="bz-name-rom">${this.esc(rom)}</span>` : '';
            return `<button type="button" class="abazar-member-dropdown-item" data-name="${this.esc(n)}" onmousedown="event.preventDefault()" onclick="App.nameSuggestPick(this)">${this.esc(n)}${hint}</button>`;
        }).join('');
        this._nameSuggestInput = input;
        el.classList.add('open');
        this.nameSuggestPosition();
        this._nameSuggestMakeRoom(input);
        this.nameSuggestPosition();
        /* Each time the list opens, start from the first name. */
        el.scrollTop = 0;
        /* Track the keyboard while the list is open: it can open late, and the
           app is edge to edge, so the page height does not always change. */
        if (this._nameSuggestTimer) clearInterval(this._nameSuggestTimer);
        this._nameSuggestTimer = setInterval(() => this.nameSuggestPosition(), 150);
    },

    /* Place the list under the box (or above it), and keep it there when the
       page scrolls or the phone keyboard opens. */
    nameSuggestPosition() {
        const input = this._nameSuggestInput;
        const el = document.getElementById('bz-name-suggest');
        if (!input || !el || !el.classList.contains('open')) return;
        if (!document.body.contains(input)) { this.nameSuggestHide(); return; }
        const anchor = input.closest('.bz-input-wrap') || input;
        const box = anchor.getBoundingClientRect();
        /* Close right away when the box is on a hidden page, so the list does
           not stay over the previous page after back. */
        if (!input.offsetParent || (box.width === 0 && box.height === 0)) { this.nameSuggestHide(); return; }
        /* Use the visible area, so the list stays above the phone keyboard. */
        const { viewTop, viewBottom } = this._nameSuggestView();
        const gap = 6, margin = 8;
        const roomBelow = Math.max(0, Math.floor(viewBottom - margin - (box.bottom + gap)));
        const roomAbove = Math.max(0, Math.floor((box.top - gap) - viewTop - margin));
        el.style.width = 'max-content';
        const w = Math.min(el.offsetWidth || 200, window.innerWidth - 24);
        /* scrollHeight is the full list height. Do not clear max-height to
           measure: that grows the box and resets the user's scroll position. */
        const h = el.scrollHeight;
        let top, maxH;
        if (h <= roomBelow || roomBelow >= roomAbove) {
            top = box.bottom + gap;
            maxH = roomBelow;
        } else {
            maxH = roomAbove;
            top = box.top - gap - Math.min(h, maxH);
        }
        const mh = Math.max(0, maxH) + 'px';
        const l = Math.max(12, Math.min(box.left, window.innerWidth - w - 12)) + 'px';
        const t = Math.max(viewTop + margin, top) + 'px';
        const wk = w + 'px';
        /* Write only changed values, so the 150 ms keyboard check never
           interrupts scrolling. */
        if (el.style.width !== wk) el.style.width = wk;
        if (el.style.maxHeight !== mh) el.style.maxHeight = mh;
        if (el.style.overflowY !== 'auto') el.style.overflowY = 'auto';
        if (el.style.left !== l) el.style.left = l;
        if (el.style.top !== t) el.style.top = t;
    },

    nameSuggestHide() {
        const el = document.getElementById('bz-name-suggest');
        if (el) el.classList.remove('open');
        if (this._nameSuggestTimer) { clearInterval(this._nameSuggestTimer); this._nameSuggestTimer = null; }
        this._nameSuggestInput = null;
    },

    nameSuggestPick(btn) {
        const input = this._nameSuggestInput;
        if (!input || !btn) return;
        input.value = btn.getAttribute('data-name') || btn.textContent;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        this.nameSuggestHide();
        this._skipSuggestFocus = true;
        input.focus();
        this._skipSuggestFocus = false;
    },

    bzAddItemRow() {
        this._bzItems.push({ name: '', qty: '', unit: 'kg', cost: '' });
        const div = document.getElementById('bz-item-rows');
        const idx = this._bzItems.length - 1;
        const row = document.createElement('div');
        row.className = 'bz-item-row';
        row.innerHTML = `<div class="bz-input-wrap"><span class="material-icons-round">shopping_bag</span><input class="bz-input" data-name-list="bz-item-name-list" placeholder="Item name" oninput="App.bzUpdateItem(${idx},'name',this.value)"></div>
            ${this.bzQtyRowHtml(idx)}
            <div class="bz-input-wrap bz-cost-wrap"><input class="bz-input" type="number" placeholder="Cost" oninput="App.bzUpdateItem(${idx},'cost',this.value)"></div>`;
        div.appendChild(row);
    },

    bzRenderRows() {
        const div = document.getElementById('bz-item-rows');
        if (!div) return;
        if (!(this._bzItems || []).length) this._bzItems = [{ name: '', qty: '', unit: 'kg', cost: '' }];
        div.innerHTML = this._bzItems.map((it, idx) => `
            <div class="bz-item-row">
                <div class="bz-input-wrap"><span class="material-icons-round">shopping_bag</span><input class="bz-input" data-name-list="bz-item-name-list" placeholder="Item name" value="${this.esc(it.name || '')}" oninput="App.bzUpdateItem(${idx},'name',this.value)"></div>
                ${this.bzQtyRowHtml(idx)}
                <div class="bz-input-wrap bz-cost-wrap"><input class="bz-input" type="number" placeholder="Cost" value="${this.esc(String(it.cost || ''))}" oninput="App.bzUpdateItem(${idx},'cost',this.value)"></div>
            </div>`).join('');
    },

    bzOpenFromText() {
        document.getElementById('modal-title').textContent = 'Add from Text';
        document.getElementById('modal-body').innerHTML = `
            <textarea id="bzft-text" class="bzft-textarea" rows="8" placeholder="চাল 5kg 300Dal 100&#10;peyaj 50&#10;আলু ৩০&#10;কাঁচামরিচ 250g 30"></textarea>
            <p class="bz-hint" data-lang-key="ae_ft_hint">Enter items one per line or separate them with commas: Name · Qty+Unit · Expense. Qty and unit are optional. Example: চাল 5kg 300, ডাল 100</p>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-btns bzft-btns">
                <button class="btn-modal-cancel" onclick="App.closeModal()">Cancel</button>
                <button class="btn-modal-cancel" onclick="App.bzftPaste()">Paste</button>
                <button class="btn-modal-add" onclick="App.bzFromTextSave()">Save</button>
            </div>`;
        this.applyLanguage();
        this.openModal();
        const ta = document.getElementById('bzft-text');
        if (ta) setTimeout(() => ta.focus(), 150);
    },

    async bzftPaste() {
        const ta = document.getElementById('bzft-text');
        if (!ta) return;
        let text = '';
        let blocked = false;
        try {
            if (window.AndroidBridge && typeof window.AndroidBridge.getClipboardText === 'function') {
                text = window.AndroidBridge.getClipboardText() || '';
            } else if (navigator.clipboard && navigator.clipboard.readText) {
                try { text = await navigator.clipboard.readText(); } catch (e) { blocked = true; }
            } else {
                blocked = true;
            }
        } catch (e) {
            blocked = true;
        }
        if (text) { ta.value = ta.value ? ta.value.replace(/\s+$/, '') + '\n' + text : text; ta.focus(); }
        else {
            ta.focus();
            this.toast(blocked ? 'Clipboard blocked — long-press to paste' : 'Clipboard is empty', 'info');
        }
    },

    bzParseFromText(raw) {
        const toNums = s => s.replace(/[\u09e6-\u09ef]/g, d => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
        let t = toNums(String(raw || ''));
        t = t.replace(/(\d),(\d)/g, '$1$2').replace(/৳/g, ' ').replace(/।/g, '\n').replace(/,(?!\d)/g, '\n');
        const nuRe = /\d+(?:\.\d+)?\s*(?:kgs|kg|gm|ml|ltr|lt|pcs|pc|g|l)?/gi;
        let out = '', last = 0, m;
        while ((m = nuRe.exec(t))) {
            const end = m.index + m[0].length;
            out += t.slice(last, end);
            if (end < t.length && /[A-Za-z\u0980-\u09ff]/.test(t[end])) out += '\n';
            last = end;
        }
        out += t.slice(last);
        const unitMap = { kg: 'kg', kgs: 'kg', g: 'g', gm: 'g', ml: 'ml', l: 'l', lt: 'l', ltr: 'l', pcs: 'pcs', pc: 'pcs' };
        const items = [];
        const skipped = [];
        out.split('\n').forEach(rawLine => {
            const line = rawLine.trim();
            if (!line) return;
            const firstDig = line.search(/\d/);
            if (firstDig < 0) { skipped.push(line); return; }
            const name = line.slice(0, firstDig).replace(/[\s:：\-–—,]+$/, '').trim();
            if (!name) { skipped.push(line); return; }
            const toks = [];
            const re = /(\d+(?:\.\d+)?)\s*([A-Za-z]+)?/g;
            const rest = line.slice(firstDig);
            let mm;
            while ((mm = re.exec(rest))) {
                const u = (mm[2] || '').toLowerCase();
                toks.push({ n: mm[1], u: unitMap[u] || '' });
            }
            if (!toks.length) { skipped.push(line); return; }
            let qty = '', unit = '', cost = '';
            const ui = toks.findIndex(x => x.u);
            if (ui >= 0) {
                qty = toks[ui].n;
                unit = toks[ui].u;
                for (let i = toks.length - 1; i > ui; i--) { if (!toks[i].u) { cost = toks[i].n; break; } }
                if (!cost) { for (let i = ui - 1; i >= 0; i--) { if (!toks[i].u) { cost = toks[i].n; break; } } }
            } else if (toks.length >= 2) {
                qty = toks[0].n;
                cost = toks[toks.length - 1].n;
            } else {
                cost = toks[0].n;
            }
            items.push({ name, qty, unit, cost });
        });
        return { items, skipped };
    },

    bzFromTextSave() {
        const ta = document.getElementById('bzft-text');
        const text = ta ? ta.value : '';
        if (!text.trim()) { this.toast('Type or paste items first', 'error'); return; }
        const res = this.bzParseFromText(text);
        if (!res.items.length) { this.toast('No items found — check the format', 'error'); return; }
        this._bzItems = (this._bzItems || []).filter(i => (i.name || '').trim() || String(i.cost || '').trim());
        res.items.forEach(it => this._bzItems.push({ name: it.name, qty: it.qty, unit: it.unit || '', cost: it.cost }));
        this.bzRenderRows();
        this.bzRenderFooter();
        this.closeModal();
        let msg = `Added ${res.items.length} item${res.items.length === 1 ? '' : 's'}`;
        if (res.skipped.length) msg += `, skipped ${res.skipped.length} line${res.skipped.length === 1 ? '' : 's'}`;
        this.toast(msg, res.skipped.length ? 'info' : 'success');
    },

    _bzUtilCard(el) {
        if (el && el.closest) {
            const root = el.closest('.bz-util-members');
            if (root) { this._bzUtilRoot = root; return root; }
        }
        if (this._bzUtilRoot && document.body.contains(this._bzUtilRoot)) return this._bzUtilRoot;
        const found = document.querySelector('#addcost-body .bz-util-members') || document.querySelector('.bz-util-members');
        this._bzUtilRoot = found;
        return found;
    },

    bzToggleAll(el) {
        const root = this._bzUtilCard(el);
        if (!root) return;
        const all = [...root.querySelectorAll('.bz-util-member input')];
        const allChecked = all.length > 0 && all.every(c => c.checked);
        all.forEach(c => { c.checked = !allChecked; });
        const sa = root.querySelector('.bz-util-selectall input[type="checkbox"]');
        if (sa) sa.checked = !allChecked;
        this.bzUpdateUtilCount(root);
    },

    bzToggleAllCb(el) {
        const root = this._bzUtilCard(el);
        if (!root) return;
        const checked = !!(el && el.checked);
        root.querySelectorAll('.bz-util-member input').forEach(c => { c.checked = checked; });
        this.bzUpdateUtilCount(root);
    },

    /* All selected collapses the name list; anything less shows every name.
       The caret flips the list by hand without changing the selection. */
    bzToggleList(el) {
        const root = this._bzUtilCard(el);
        if (!root) return;
        root.dataset.listOpen = root.dataset.listOpen === '1' ? '0' : '1';
        this._bzApplyUtilListState(root);
    },

    _bzApplyUtilListState(root) {
        if (!root) return;
        const list = root.querySelector('.bz-util-members-list');
        const caret = root.querySelector('.bz-select-caret .material-icons-round');
        const open = root.dataset.listOpen === '1';
        if (list) list.style.display = open ? '' : 'none';
        if (caret) caret.textContent = open ? 'expand_less' : 'expand_more';
        /* The floating Add pill would cover the last name while the amount
           rows are open, so the footer joins the page flow for that state. */
        const page = root.closest('#page-addcost');
        const footer = page ? page.querySelector('.aam-footer') : null;
        if (footer) footer.classList.toggle('util-list-open', open);
    },

    _bzUtilListIsOpen() {
        const root = document.querySelector('#page-addcost .bz-util-members') || document.querySelector('.bz-util-members');
        return !!(root && root.dataset.listOpen === '1');
    },

    /* Shares are kept in cents so the rows always add back up to the total. */
    _bzUtilTotalCents() {
        return Math.max(0, Math.round((parseFloat(this._bzUtilAmount) || 0) * 100));
    },

    _bzUtilCheckedNames(root) {
        if (!root) return (this._bzUtilSelected || []).slice();
        return [...root.querySelectorAll('.bz-util-member input[type="checkbox"]')]
            .filter(c => c.checked)
            .map(c => c.dataset.member);
    },

    _bzSplitCents(totalCents, names) {
        const out = {};
        const n = names.length;
        if (!n) return out;
        const base = Math.floor(totalCents / n);
        let extra = totalCents - base * n;
        names.forEach(name => {
            out[name] = base + (extra > 0 ? 1 : 0);
            if (extra > 0) extra--;
        });
        return out;
    },

    _bzCentsText(cents) {
        const v = (Math.max(0, Math.round(cents || 0)) / 100).toFixed(2);
        return v.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
    },

    _bzSyncUtilShares(root, skipName) {
        root = root || this._bzUtilCard();
        if (!root) return;
        const shares = this._bzUtilShares || {};
        root.querySelectorAll('.bz-util-member').forEach(row => {
            const cb = row.querySelector('input[type="checkbox"]');
            const inp = row.querySelector('.bz-util-share-input');
            if (!cb || !inp) return;
            const name = cb.dataset.member;
            row.classList.toggle('off', !cb.checked);
            inp.disabled = !cb.checked;
            if (name === skipName) return;
            inp.value = cb.checked ? this._bzCentsText(shares[name] || 0) : '';
        });
    },

    _bzResetUtilShares(root) {
        root = root || this._bzUtilCard();
        const selected = this._bzUtilCheckedNames(root);
        this._bzUtilShares = this._bzSplitCents(this._bzUtilTotalCents(), selected);
        this._bzSyncUtilShares(root);
    },

    bzUtilAmountChanged(el) {
        if (el) this._bzUtilAmount = el.value;
        this.bzRenderFooter();
        this._bzResetUtilShares();
    },

    /* Typing one person's share gives everyone else an equal cut of what is
       left, so the rows keep adding up to the total bill. */
    bzUtilShareInput(el) {
        const root = this._bzUtilCard(el);
        if (!root || !el) return;
        const name = el.dataset.member;
        const selected = this._bzUtilCheckedNames(root);
        if (!selected.includes(name)) return;
        const total = this._bzUtilTotalCents();
        const raw = String(el.value || '').trim();
        let cents = raw === '' ? 0 : Math.round((parseFloat(raw) || 0) * 100);
        if (!isFinite(cents) || cents < 0) cents = 0;
        if (cents > total) cents = total;
        const others = selected.filter(n => n !== name);
        const rest = this._bzSplitCents(Math.max(0, total - cents), others);
        this._bzUtilShares = Object.assign({}, this._bzUtilShares, rest, { [name]: cents });
        /* Leave the field being typed in alone (apart from clamping); redraw
           every other row with its new share. */
        if (raw !== '' && this._bzCentsText(cents) !== el.value) el.value = this._bzCentsText(cents);
        this._bzSyncUtilShares(root, name);
    },

    bzUpdateUtilCount(el) {
        const root = this._bzUtilCard(el);
        if (!root) return;
        const all = [...root.querySelectorAll('.bz-util-member input[type="checkbox"]')];
        const checked = all.filter(c => c.checked).length;
        const countEl = root.querySelector('.bz-util-count');
        if (countEl) countEl.textContent = `${checked}/${all.length} selected`;
        const sa = root.querySelector('.bz-util-selectall input[type="checkbox"]');
        if (sa) sa.checked = all.length > 0 && checked === all.length;
        root.dataset.listOpen = (all.length > 0 && checked === all.length) ? '0' : '1';
        this._bzUtilSelected = all.filter(c => c.checked).map(c => c.dataset.member);
        this._bzResetUtilShares(root);
        this._bzApplyUtilListState(root);
        this.bzRenderFooter();
    },

    bzRenderFooter() {
        const left = document.getElementById('bz-footer-left');
        const total = document.getElementById('bz-footer-total');
        const headerTotal = document.getElementById('bz-header-total');
        let sum = 0;
        if (this._bzTab === 'bazar') {
            const items = this._bzItems.filter(i => i.name || i.cost);
            sum = items.reduce((s, i) => s + (parseFloat(i.cost) || 0), 0);
            if (left) { left.textContent = `Paid by: ${this._bzMoneyBy || 'none'}  total`; left.style.display = ''; }
            if (total) { total.textContent = '৳ ' + this.fmtNum(sum); total.style.display = ''; }
        } else {
            sum = parseFloat(this._bzUtilAmount) || 0;
            if (left) left.style.display = 'none';
            if (total) total.style.display = 'none';
        }
        if (headerTotal) headerTotal.textContent = '৳ ' + this.fmtNum(sum);
    },

    async bzSave() {
        if (!this.checkPerm('bazarEntry')) return false;
        const dateKey = this._bzDate;
        const userName = this.currentUser?.displayName || 'Unknown';
        const writes = [];
        const offline = this._offline();
        if (this._bzTab === 'bazar') {
            const items = this._bzItems.filter(i => i.name && i.cost);
            if (!items.length) { this.toast('Add at least one item', 'error'); return false; }
            if (!this._bzMoneyBy) { this.toast('Paid by: pick a name', 'error'); return false; }
            if (!this._bzDoneBy) { this.toast('Pick who did the shopping', 'error'); return false; }
            for (const item of items) {
                writes.push(this._saveWrite(`messes/${this.messId}/bazarItems`, {
                    name: this._bzFixName(item.name || ''), qty: (item.qty || '').toString().trim(), unit: (item.unit || '').toString().trim(),
                    cost: parseFloat(item.cost) || 0,
                    memberId: this._bzMoneyBy, doneBy: this._bzDoneBy || '', date: dateKey, category: 'bazar', addedBy: userName, createdAt: Date.now()
                }));
            }
        } else {
            const amt = parseFloat(this._bzUtilAmount) || 0;
            if (!amt) { this.toast('Enter bill amount', 'error'); return false; }
            if (!this._bzUtilType) { this.toast('Pick a type', 'error'); return false; }
            const selected = (this._bzUtilSelected || []).slice();
            if (!selected.length) { this.toast('Divided to: select at least one member', 'error'); return false; }
            /* Use the amounts shown in the open list; the last row takes any
               leftover cent so the saved shares match the bill exactly. */
            const shares = Object.assign(this._bzSplitCents(this._bzUtilTotalCents(), selected), this._bzUtilShares || {});
            let diff = this._bzUtilTotalCents() - selected.reduce((s, n) => s + (shares[n] || 0), 0);
            shares[selected[selected.length - 1]] = (shares[selected[selected.length - 1]] || 0) + diff;
            for (const name of selected) {
                writes.push(this._saveWrite(`messes/${this.messId}/bazarItems`, {
                    name: this._bzUtilType, cost: (shares[name] || 0) / 100,
                    memberId: this._bzUtilMoneyBy || 'Manager', splitWith: name, date: dateKey, category: 'utility', addedBy: userName, createdAt: Date.now()
                }));
            }
        }
        // Close first and write afterwards: the form never waits on the network.
        this.closeModal();
        this._cacheClearAll();
        this.loadBazarList();
        if (offline) { return true; }
        Promise.allSettled(writes).then(results => {
            const failed = results.filter(r => r.status !== 'fulfilled' || r.value === false).length;
            if (!failed) this.toast('Added!', 'success');
            this.loadBazarList();
        });
        return true;
    },
    // Add buttons save through here: offline the change goes straight into the
    // queue (so every list shows it and nothing waits on the network); online
    // it goes to Firebase.
    _saveWrite(path, data, method) {
        method = method || 'push';
        if (this._offline()) { this._queueOfflineWrite(path, data, method); this.toast('Saved offline. Syncs when online', 'info'); return Promise.resolve(true); }
        return this._dbWrite(path, data, method);
    },
    // Overlays queued (not yet synced) changes on a fetched map so a page shows
    // what was saved offline: pushes become pending rows, set/update merge into
    // their child path, remove drops it.
    _applyPending(path, map) {
        const out = map || {};
        const base = String(path || '').split('/').filter(Boolean);
        this._pendingWrites(path).forEach((q, i) => {
            const rel = String(q.path || '').split('/').filter(Boolean).slice(base.length);
            if (q.method === 'remove') {
                if (!rel.length) { Object.keys(out).forEach(k => { delete out[k]; }); return; }
                let node = out;
                for (let n = 0; n < rel.length - 1 && node; n++) node = node[rel[n]];
                if (node) delete node[rel[rel.length - 1]];
                return;
            }
            if (!rel.length) {
                if (q.method === 'push' || !q.method) out['pending_' + (q.id || ((q.ts || 0) + '_' + i))] = Object.assign({ pending: true }, q.data || {});
                else Object.assign(out, q.data || {});
                return;
            }
            let node = out;
            for (let n = 0; n < rel.length - 1 && node; n++) {
                node[rel[n]] = node[rel[n]] || {};
                node = node[rel[n]];
            }
            if (!node) return;
            const last = rel[rel.length - 1];
            if (q.data === null || typeof q.data !== 'object') node[last] = q.data;
            else node[last] = Object.assign({}, node[last] || {}, q.data || {});
        });
        return out;
    },
    // A row that exists only in the offline queue is keyed by its queued
    // change (see _applyPending). Editing or deleting such a row has to change
    // that queued change itself — queueing a second write for the temporary
    // key left the server with the original row plus the edit after sync.
    _pendingQueueIndex(key) {
        const m = /^pending_(.+)$/.exec(String(key || ''));
        if (!m) return -1;
        let queue = [];
        try { queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]'); } catch (e) { return -1; }
        const byId = queue.findIndex(q => q.id && q.id === m[1]);
        if (byId >= 0) return byId;
        // Rows queued by an older build carry only the timestamp and index.
        const legacy = /^(\d+)_(\d+)$/.exec(m[1]);
        if (legacy) { const i = parseInt(legacy[2], 10); if (queue[i]) return i; }
        return -1;
    },
    // Edit a change that has not reached the server yet: rewrite the queued
    // row instead of sending an update for a key the server has never seen.
    _editPendingWrite(key, data) {
        const i = this._pendingQueueIndex(key);
        if (i < 0) return false;
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            queue[i].data = Object.assign({}, queue[i].data || {}, data || {});
            localStorage.setItem('mess_offline_queue', JSON.stringify(queue));
            return true;
        } catch (e) { return false; }
    },
    // Delete a change that has not reached the server yet: drop the queued row,
    // so the item is not created after the user removed it offline.
    _dropPendingWrite(key) {
        const i = this._pendingQueueIndex(key);
        if (i < 0) return false;
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            queue.splice(i, 1);
            localStorage.setItem('mess_offline_queue', JSON.stringify(queue));
            return true;
        } catch (e) { return false; }
    },

    bzClose() { this.closeModal(); },

    bzOnDateChange(val) {
        if (!val) return;
        this._bzDate = val;
        const dd = new Date(val + 'T00:00:00');
        const el = document.getElementById('bz-date-text');
        if (el) el.textContent = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})}, ${dd.getFullYear()}`;
    },

    bzPickDate() { this._pickAppDate(this._bzDate, v => this.bzOnDateChange(v)); },

    async loadAddDeposit() {
        if (!this.messId) return;
        if (!this.checkPerm('moneyManage')) { this.navigate('balance'); return; }
        const members = await this._cachedMembers();
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare((members[b]?.name || '')));
        const names = mids.map(id => members[id]?.name || 'Unknown');
        const now = new Date();
        this._depDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        const dd = new Date(this._depDate + 'T00:00:00');
        const dateStr = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})}, ${dd.getFullYear()}`;
        this._depCategory = 'meal';
        this._depSelected = null;
        document.getElementById('adddeposit-body').innerHTML = `
            <div class="bz-tabs" style="padding:0 0 8px">
                <button class="bz-tab active" data-tab="meal" onclick="App.depSwitchTab('meal')"><span class="material-icons-round">restaurant</span> Meal</button>
                <button class="bz-tab" data-tab="utility" onclick="App.depSwitchTab('utility')"><span class="material-icons-round">lightbulb</span> Rent, Utilities & Others</button>
                <span id="dep-header-total" style="margin-left:auto;font-size:16px;font-weight:700;color:var(--primary)">৳ 0</span>
            </div>
            <div class="dep-label" data-lang-key="ad_select_date">Select deposit date</div>
            <div class="dep-date" style="position:relative;cursor:pointer" onclick="App.depPickDate()"><span class="material-icons-round">calendar_month</span> <span id="dep-date-text">${dateStr}</span><span class="material-icons-round" style="margin-left:auto;font-size:18px;color:#999">expand_more</span></div>
            <div class="dep-label">Deposited by:</div>
            <div class="dep-chips" id="dep-chips">
                ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.depPick(this)">${n}</button>`).join('')}
            </div>
            <div class="dep-input-wrap"><span class="dep-taka">৳</span><input class="dep-input" id="dep-amount" type="number" placeholder="Enter Amount" oninput="App.depUpdateFooter()"></div>`;
    },

    saveDepositPage() {
        if (!this.checkPerm('moneyManage')) return;
        const memberName = this._depSelected;
        const amount = parseFloat(document.getElementById('dep-amount')?.value) || 0;
        if (!memberName) { this.toast('Deposited by: pick a name', 'error'); return; }
        if (!amount) { this.toast('Enter an amount', 'error'); return; }
        const category = this._depCategory || 'meal';
        const addedBy = this.currentUser?.displayName || 'Unknown';
        const offline = this._offline();
        this._saveWrite(`messes/${this.messId}/deposits`, { memberId: memberName, amount, date: this._depDate, category, addedBy, createdAt: Date.now() }, 'push');
        this._cacheClearAll();
        if (offline) this.toast('Saved offline. Syncs when online', 'info');
        else this.toast('Deposit added!', 'success');
        this.navigate('balance');
    },

    async showAddDeposit() {
        if (!this.messId) return;
        if (!this.checkPerm('moneyManage')) return;
        const members = await this._cachedMembers();
        const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare(members[b]?.name || ''));
        const names = mids.map(id => members[id]?.name || 'Unknown');
        const now = new Date();
        this._depDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        const dateStr = `${now.getDate()} ${now.toLocaleDateString('en-US',{month:'long'})}, ${now.getFullYear()}`;
        this._depCategory = 'meal';
        document.getElementById('modal-title').textContent = 'Add Deposit';
        document.getElementById('modal-body').innerHTML = `
            <div class="bz-tabs" style="padding:0 0 12px">
                <button class="bz-tab active" data-tab="meal" onclick="App.depSwitchTab('meal')"><span class="material-icons-round">restaurant</span> Meal</button>
                <button class="bz-tab" data-tab="utility" onclick="App.depSwitchTab('utility')"><span class="material-icons-round">lightbulb</span> Rent, Utilities & Others</button>
                <span id="dep-header-total" style="margin-left:auto;font-size:16px;font-weight:700;color:var(--primary)">৳ 0</span>
            </div>
            <div class="dep-label" data-lang-key="ad_select_date">Select deposit date</div>
            <div class="dep-date" style="position:relative;cursor:pointer" onclick="App.depPickDate()"><span class="material-icons-round">calendar_month</span> <span id="dep-date-text">${dateStr}</span><span class="material-icons-round" style="margin-left:auto;font-size:18px;color:#999">expand_more</span></div>
            <div class="dep-label">Deposited by:</div>
            <div class="dep-chips" id="dep-chips">
                ${names.map(n => `<button class="dep-chip" data-name="${n}" onclick="App.depPick(this)">${n}</button>`).join('')}
            </div>
            <div class="dep-input-wrap"><span class="dep-taka">৳</span><input class="dep-input" id="dep-amount" type="number" placeholder="Enter Amount" oninput="App.depUpdateFooter()"></div>`;
        document.getElementById('modal-footer').innerHTML = `
            <div class="dep-footer-row">
                <span class="dep-footer-hint" id="dep-footer-left">Deposited by: none</span>
                <span class="dep-footer-total" id="dep-footer-total">৳ 0</span>
            </div>
            <div class="dep-footer-btns">
                <button class="btn-modal-add" onclick="App.saveDeposit()">Add</button>
            </div>`;
        this._depSelected = null;
        this.applyLanguage();
        this.openModal();
    },

    depSwitchTab(tab) {
        this._depCategory = tab;
        document.querySelectorAll('.bz-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
    },

    depPick(el) {
        document.querySelectorAll('.dep-chip').forEach(c => c.classList.remove('active'));
        el.classList.add('active');
        this._depSelected = el.dataset.name;
        this.depUpdateFooter();
    },

    depUpdateFooter() {
        const amt = parseFloat(document.getElementById('dep-amount')?.value) || 0;
        const total = document.getElementById('dep-footer-total');
        const left = document.getElementById('dep-footer-left');
        if (total) total.textContent = '৳ ' + this.fmtNum(amt);
        if (left) left.textContent = `Deposited by: ${this._depSelected || 'none'}  total`;
        const headerTotal = document.getElementById('dep-header-total');
        if (headerTotal) headerTotal.textContent = '৳ ' + this.fmtNum(amt);
    },

    depOnDateChange(val) {
        if (!val) return;
        this._depDate = val;
        const dd = new Date(val + 'T00:00:00');
        const el = document.getElementById('dep-date-text');
        if (el) el.textContent = `${dd.getDate()} ${dd.toLocaleDateString('en-US',{month:'long'})}, ${dd.getFullYear()}`;
    },

    depPickDate() { this._pickAppDate(this._depDate, v => this.depOnDateChange(v)); },

    async saveDeposit() {
        if (!this.checkPerm('moneyManage')) return;
        const memberName = this._depSelected;
        const amount = parseFloat(document.getElementById('dep-amount')?.value) || 0;
        if (!memberName) { this.toast('Deposited by: pick a name', 'error'); return; }
        if (!amount) { this.toast('Enter an amount', 'error'); return; }
        const category = this._depCategory || 'meal';
        const addedBy = this.currentUser?.displayName || 'Unknown';
        const offline = this._offline();
        this._saveWrite(`messes/${this.messId}/deposits`, { memberId: memberName, amount, date: this._depDate, category, addedBy, createdAt: Date.now() }, 'push');
        this.closeModal();
        this._cacheClearAll();
        this.loadManagerMoney();
        if (offline) this.toast('Saved offline. Syncs when online', 'info');
        else this.toast('Deposit added!', 'success');
    },

    async loadProfile() {
        // Ensure "Update App" button exists in the DOM
        const moreSection = Array.from(document.querySelectorAll('.aprof-section')).find(s => s.querySelector('[data-lang-key="prof_more"]'));
        if (moreSection) {
            const card = moreSection.querySelector('.aprof-card');
            if (card && !document.getElementById('row-update-app')) {
                card.insertAdjacentHTML('beforeend', `
                    <div class="aprof-row" id="row-update-app" onclick="App.checkUpdate()" style="display: flex !important; border-top: 1px solid var(--card-border);">
                        <span class="material-icons-round">system_update</span>
                        <span class="aprof-label" style="flex: 1; font-size: 15px; color: var(--text);">Update App</span>
                        <span class="material-icons-round aprof-chevron" style="font-size: 20px !important; color: var(--text) !important; opacity: .3 !important;">chevron_right</span>
                    </div>
                `);
            }
        }
        
        setTimeout(() => this._applyPlatformRows(), 200); // Small delay to ensure DOM is ready
        this._refreshUpdateBadge(); // native only: keeps the row's update state current
        const autoUpd = document.getElementById('prof-auto-update');
        // Auto Update is ON by default: a fresh install (no stored choice) gets
        // the launch scan; only an explicit "off" ('0') disables it.
        const autoUpdPref = localStorage.getItem('mess_auto_update');
        if (autoUpdPref === null) { try { localStorage.setItem('mess_auto_update', '1'); } catch (e) {} }
        if (autoUpd) autoUpd.checked = autoUpdPref !== '0';
        this.loadElectricity();
        if (!this.currentUser) return;
        const u = this.currentUser;
        document.getElementById('prof-name').textContent = u.displayName || 'User';
        document.getElementById('prof-email').textContent = u.email || '-';
        try {
            if (window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) {
                const info = await Capacitor.Plugins.App.getInfo();
                const vEl = document.querySelector('[data-lang-key="prof_version"]');
                if (vEl) vEl.textContent = `Version ${info.version} (build ${info.build})`;
            }
        } catch (e) {}
        // Opening Settings re-reads the Google profile so the name and Gmail
        // photo always match the account, never a stale cached copy.
        try { await this.refreshUserProfile(); } catch (e) { this._applyMyAvatar(); }
        const saved = localStorage.getItem('mess_theme') || 'system';
        const dt = document.getElementById('prof-device-theme');
        const ot = document.getElementById('prof-oled-theme');
        if (dt) dt.checked = saved === 'system';
        if (ot) ot.checked = saved === 'oled';
        const toggle = document.getElementById('prof-lang-toggle');
        if (toggle) {
            const lang = localStorage.getItem('mess_lang') || 'en';
            toggle.dataset.lang = lang;
            const txt = toggle.querySelector('.lt-text');
            if (txt) txt.textContent = lang === 'bn' ? 'BN' : 'EN';
        }
    },

    copyCode() {
        if (!this.messCode) return;
        const p = navigator.clipboard?.writeText(this.messCode);
        (p || Promise.resolve()).then(() => this.toast('Copied!', 'info')).catch(() => {});
    },

    toggleDeviceTheme(checked) {
        if (checked) {
            this.theme = 'system';
        } else {
            this.theme = 'light';
        }
        localStorage.setItem('mess_theme', this.theme);
        this.applyTheme();
        this._updateThemeToggles();
    },
    toggleOledTheme(checked) {
        if (checked) {
            this.theme = 'oled';
        } else {
            this.theme = 'light';
        }
        localStorage.setItem('mess_theme', this.theme);
        this.applyTheme();
        this._updateThemeToggles();
    },
    _updateThemeToggles() {
        const saved = this.theme;
        const dt = document.getElementById('prof-device-theme');
        const ot = document.getElementById('prof-oled-theme');
        if (dt) dt.checked = saved === 'system';
        if (ot) ot.checked = saved === 'oled';
    },
    _isSystemDark() {
        return window._androidDarkMode !== undefined ? window._androidDarkMode : window.matchMedia('(prefers-color-scheme: dark)').matches;
    },
    applyTheme() {
        const saved = localStorage.getItem('mess_theme') || 'system';
        this.theme = saved;
        let resolved = saved;
        if (saved === 'system') {
            resolved = this._isSystemDark() ? 'oled' : 'light';
        }
        if (resolved === 'oled') {
            document.documentElement.setAttribute('data-theme', 'oled');
        } else {
            document.documentElement.removeAttribute('data-theme');
        }
        const bgColor = resolved === 'oled' ? '#0a0a0a' : '#f2f4f8';
        const fgColor = resolved === 'oled' ? '#ffffff' : '#14181f';
        this._setSystemBars(bgColor, fgColor);
        this._updateThemeToggles();
        try { if (window.AndroidBridge?.saveTheme) AndroidBridge.saveTheme(this.theme); } catch(e) {}
    },
    _setSystemBars(bgColor, fgColor) {
        try {
            const meta = document.querySelector('meta[name="theme-color"]');
            if (meta) meta.setAttribute('content', bgColor);
            else { const m = document.createElement('meta'); m.name = 'theme-color'; m.content = bgColor; document.head.appendChild(m); }
        } catch (e) {}
        const setBars = (retry) => {
            try { if (window.AndroidBridge?.setStatusBarColor) AndroidBridge.setStatusBarColor(bgColor); } catch (e) {}
            try {
                if (window.Capacitor?.Plugins?.SystemBars) {
                    const p = window.Capacitor.Plugins.SystemBars.setColors({ color: bgColor });
                    if (p && p.catch) p.catch(() => {});
                } else {
                    if (window.Capacitor?.Plugins?.StatusBar) {
                        const isDark = bgColor === '#0a0a0a';
                        const p1 = window.Capacitor.Plugins.StatusBar.setStyle({ style: isDark ? 'DARK' : 'LIGHT' });
                        if (p1 && p1.catch) p1.catch(() => {});
                        const p2 = window.Capacitor.Plugins.StatusBar.setBackgroundColor({ color: bgColor });
                        if (p2 && p2.catch) p2.catch(() => {});
                    }
                    if (window.Capacitor?.Plugins?.NavigationBar) {
                        const p3 = window.Capacitor.Plugins.NavigationBar.setNavigationBarColor({ color: bgColor });
                        if (p3 && p3.catch) p3.catch(() => {});
                    }
                }
            } catch (e) {}
            if (retry > 0) setTimeout(() => setBars(retry - 1), 300);
        };
        setBars(5);
    },
    _applySafeInsets(retry) {
        try {
            if (window.AndroidBridge?.getSystemBarInsets) {
                const raw = AndroidBridge.getSystemBarInsets();
                if (typeof raw === 'string' && raw.indexOf(',') > -1) {
                    const parts = raw.split(',');
                    const sat = Math.max(0, parseInt(parts[0], 10) || 0);
                    const sab = Math.max(0, parseInt(parts[1], 10) || 0);
                    if (sat > 0 || sab > 0 || retry <= 0) {
                        const root = document.documentElement.style;
                        root.setProperty('--sat', sat + 'px');
                        root.setProperty('--sab', sab + 'px');
                        this._measureBottomBar();
                        return;
                    }
                }
            }
        } catch (e) {}
        if (retry > 0) setTimeout(() => this._applySafeInsets(retry - 1), 300);
    },
    _setupConnectivity() {
        this._syncConnectivity();
        window.addEventListener('online', () => {
            this._netProvenAt = Date.now();
            this._syncConnectivity();
        });
        window.addEventListener('offline', () => {
            // The WebView can fire "offline" on its own while the link is fine,
            // so re-check instead of turning the banner on blindly. When the
            // native check agrees there is no network, drop the "just proved
            // online" window right away so the warning appears immediately
            // instead of waiting for the next timer tick.
            if (this._nativeOnline() !== true) this._netProvenAt = 0;
            this._syncConnectivity();
        });
        try {
            db.ref('.info/connected').on('value', (snap) => {
                const connected = snap.val() === true;
                if (connected) {
                    // A live Firebase socket is proof of a working connection.
                    this._wasConnected = true;
                    this._netProvenAt = Date.now();
                    this._probeDead = false;
                    this._syncConnectivity();
                } else {
                    this._wasConnected = false;
                }
            });
        } catch (e) {}
        // While the app believes it is offline, re-check every few seconds so a
        // recovered connection clears the banner and reloads data without a restart.
        clearInterval(this._netTimer);
        this._netTimer = setInterval(() => { this._syncConnectivity(); }, 5000);
    },
    _syncConnectivity() {
        const online = this._online();
        const wasOnline = this._lastOnlineState === true;
        this._lastOnlineState = online;
        this._isOnline = online;
        this._showOnlineStatus(online && !this._probeDead);
        if (!online) return;
        this._probeDead = false;
        const warn = document.getElementById('offline-warning');
        if (warn) warn.style.display = 'none';
        if (!wasOnline) {
            try { db.goOnline(); } catch (e) {}
            // An app that opened offline gets the fresh account photo once
            // the link is back, instead of keeping the saved copy until the
            // next resume.
            try { this.refreshUserProfile(true); } catch (e) {}
            this._watchMessLive();
            // Warm every page's cache again once the link is back (after the
            // queued changes sync), so the next offline launch still has meals,
            // money, expenses and notices instead of empty pages.
            Promise.resolve(this._flushOfflineQueue()).then(() => {
                try { this._proactiveCache(this.messId); } catch (e) {}
            });
            this._refreshCurrentPage();
        }
    },
    _queueOfflineWrite(path, data, method) {
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            queue.push({ path, data, method: method || 'set', ts: Date.now(), id: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) });
            localStorage.setItem('mess_offline_queue', JSON.stringify(queue));
        } catch (e) {}
    },
    // Changes still waiting in the offline queue for a path (and its children),
    // so a page can show a change that has not reached the server yet.
    _pendingWrites(path) {
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            return queue.filter(q => q.path === path || String(q.path || '').startsWith(path + '/'));
        } catch (e) { return []; }
    },
    async _dbWrite(path, data, method) {
        method = method || 'set';
        try {
            if (method === 'set') await db.ref(path).set(data);
            else if (method === 'update') await db.ref(path).update(data);
            else if (method === 'push') await db.ref(path).push(data);
            else if (method === 'remove') await db.ref(path).remove();
            return true;
        } catch (e) {
            this._queueOfflineWrite(path, data, method);
            // A write can also time out while the app still thinks it is
            // online, so tell the member either way that it was kept.
            this.toast('Saved offline. Syncs when online', 'info');
            return false;
        }
    },
    // Claim one queued change: it leaves the queue before it is written, so a
    // second flush can never send it again, and a failed write puts it back.
    _claimOfflineWrite(item) {
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            const i = queue.findIndex(q => q.path === item.path && q.method === item.method && q.ts === item.ts);
            if (i < 0) return null;
            const claimed = queue.splice(i, 1)[0];
            localStorage.setItem('mess_offline_queue', JSON.stringify(queue));
            return claimed;
        } catch (e) { return null; }
    },
    _flushing: false,
    async _flushOfflineQueue() {
        // The reconnect tick and the live listener can both ask for a flush,
        // and a slow write keeps the first one running past the next tick, so
        // only one flush may run at a time.
        if (this._flushing) return;
        this._flushing = true;
        try {
            const queue = JSON.parse(localStorage.getItem('mess_offline_queue') || '[]');
            let done = 0;
            for (const item of queue) {
                const claimed = this._claimOfflineWrite(item);
                if (!claimed) continue;
                try {
                    if (claimed.method === 'set') await db.ref(claimed.path).set(claimed.data);
                    else if (claimed.method === 'push') await db.ref(claimed.path).push(claimed.data);
                    else if (claimed.method === 'update') await db.ref(claimed.path).update(claimed.data);
                    else if (claimed.method === 'remove') await db.ref(claimed.path).remove();
                    done++;
                } catch (e) {
                    this._queueOfflineWrite(claimed.path, claimed.data, claimed.method);
                }
            }
            if (done) this.toast(`Synced ${done} offline change(s)`, 'success');
        } catch (e) {
        } finally {
            this._flushing = false;
        }
    },
    _showOnlineStatus(online) {
        let banner = document.getElementById('connectivity-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'connectivity-banner';
            banner.innerHTML = `<span class="material-icons-round"></span><span class="conn-text"></span>`;
            document.body.appendChild(banner);
        }
        // Tell the CSS where the banner ends, so the floating Add buttons are
        // lifted above it instead of being covered by the "offline" warning.
        this._connOffline = !online;
        document.body.classList.toggle('conn-offline', !online);
        if (online) {
            banner.classList.add('hidden');
            banner.classList.remove('offline');
            try { document.documentElement.style.setProperty('--conn-banner-h', '0px'); } catch (e) {}
        } else {
            banner.classList.remove('hidden');
            banner.classList.add('offline');
            banner.querySelector('.material-icons-round').textContent = 'wifi_off';
            banner.querySelector('.conn-text').textContent = "You're offline. Syncs automatically when connected.";
            // A few extra pixels keep the floating Add button clear of the
            // banner's top edge instead of touching it.
            try { document.documentElement.style.setProperty('--conn-banner-h', ((banner.offsetHeight || 44) + 6) + 'px'); } catch (e) {}
        }
        // The pills carry a saved drag position as inline styles, so they are
        // placed again here to follow the banner in and out.
        try { const p = this._addPillSaved(); if (p) this._applyAddPillPos(p); } catch (e) {}
    },
    // ── live sync ───────────────────────────────────────────────
    // One realtime listener on the mess keeps every open app in step: when any
    // member adds a meal, expense, deposit or edit, the other members' current
    // page redraws itself in the background (no reload, no page change).
    _liveRef: null, _livePath: null, _liveHandler: null, _liveFirst: true, _liveTimer: null,
    _watchMessLive() {
        if (!this.messId || typeof db === 'undefined') return;
        const path = 'messes/' + this.messId;
        if (this._liveRef && this._livePath === path) return;
        this._stopMessLive();
        this._livePath = path;
        this._liveFirst = true;
        try {
            this._liveRef = db.ref(path);
            this._liveHandler = () => {
                // The first callback is the current snapshot, not a change.
                if (this._liveFirst) { this._liveFirst = false; return; }
                this._queueLiveRefresh();
            };
            this._liveRef.on('value', this._liveHandler, () => {});
        } catch (e) { this._liveRef = null; this._livePath = null; }
    },
    _stopMessLive() {
        clearTimeout(this._liveTimer);
        if (this._liveRef && this._liveHandler) {
            try { this._liveRef.off('value', this._liveHandler); } catch (e) {}
        }
        this._liveRef = null; this._livePath = null; this._liveHandler = null; this._liveFirst = true;
    },
    _queueLiveRefresh(attempt) {
        attempt = attempt || 0;
        if (attempt > 30) return;
        clearTimeout(this._liveTimer);
        this._liveTimer = setTimeout(() => {
            if (!this.messId || !this.currentUser) return;
            // Never yank the page out from under an open dialog or a field
            // somebody is typing into — retry once it is safe.
            const modal = document.getElementById('modal-overlay');
            const el = document.activeElement;
            const busy = (modal && modal.classList.contains('active')) ||
                (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
            if (busy) { this._queueLiveRefresh(attempt + 1); return; }
            // Data-entry pages hold unsaved input — never redraw them underneath.
            if ({ addmeal: 1, addcost: 1, adddeposit: 1 }[this.currentPage]) return;
            try { this._cacheClearAll(); } catch (e) {}
            try { this._refreshCurrentPage(true); } catch (e) {}
        }, attempt ? 1200 : 900);
    },
    _refreshCurrentPage(skipElectricity) {
        const page = this.currentPage;
        if (!page) return;
        const loaders = {
            dashboard: () => this.loadDashboard(),
            meals: () => this.loadMeals(),
            bazaar: () => this.loadBazarList(),
            balance: () => this.loadManagerMoney(),
            monthly: () => this.loadMonthly(),
            notices: () => this.loadNotices(),
            members: () => this.loadFlat(),
            bazarnote: () => this.loadBazarNote(),
            mealhistory: () => this.loadMealHistory(),
            costhistory: () => this.loadCostHistory(),
            dephistory: () => this.loadDepHistory(),
            noticehistory: () => this.loadNoticeHistory(),
            profile: () => this.loadProfile(),
            addmeal: () => this.loadAddMeal(),
            addcost: () => this.loadAddCost(),
            adddeposit: () => this.loadAddDeposit(),
            duty: () => this.loadDuty(),
            costtrash: () => this.loadCostTrash(),
            deptrash: () => this.loadDepTrash(),
            electricity: async () => { await this.loadElectricity(); this.showElectricityDetails(true); },
        };
        if (loaders[page]) {
            try { loaders[page](); } catch (e) {}
        }
        // Pull-to-refresh also updates the live meter balance and recharge history.
        if (!skipElectricity) { try { this._refreshElectricity(true); } catch (e) {} }
    },
    _hintOffline() {
        if (this._offline()) {
            this.toast('Saved offline. Syncs when online', 'info');
        }
    },
    setLanguage(lang) {
        if (lang !== 'bn' && lang !== 'en') return;
        localStorage.setItem('mess_lang', lang);
        const toggle = document.getElementById('prof-lang-toggle');
        if (toggle) {
            toggle.dataset.lang = lang;
            const txt = toggle.querySelector('.lt-text');
            if (txt) txt.textContent = lang === 'bn' ? 'BN' : 'EN';
        }
        this.applyLanguage();
        this.toast(lang === 'en' ? 'Language: English' : 'Language: বাংলা', 'info');
    },
    // Auto Update: on → scan on launch and show the forced update popup;
    // off → no background scan and no popup (Update App row still checks).
    toggleAutoUpdate(checked) {
        localStorage.setItem('mess_auto_update', checked ? '1' : '0');
        if (checked) {
            this.checkAppUpdate();
        } else {
            this.toast('Auto update off', 'info');
        }
    },
    shareApp() {
        const text = `Check out Mess Manager — A simple web-based mess management application designed to help users organize shared-mess information, manage members, track meals and expenses, and calculate rent, utility, cook, and other bills all in one place.\n\nDownload: https://u2l.ai/MessManager`;
        if (window.Capacitor?.Plugins?.Share) {
            window.Capacitor.Plugins.Share.share({ title: 'Mess Manager', text }).catch(() => {});
        } else if (navigator.share) {
            navigator.share({ title: 'Mess Manager', text }).catch(() => {});
        } else {
            navigator.clipboard?.writeText(text).then(() => this.toast('Copied!', 'success'));
        }
    },
    _applyPlatformRows() {
        const native = !!(window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform());

        const shareRow = document.getElementById('row-share-app');
        const updateRow = document.getElementById('row-update-app');
        const autoRow = document.getElementById('row-auto-update');

        // Share App is available on both: native uses the Share plugin,
        // web falls back to navigator.share or clipboard copy.
        if (shareRow) shareRow.style.display = 'flex';
        if (updateRow) {
            updateRow.style.display = 'flex';
            // The app updates itself in place; a browser has no in-app update,
            // so the web build offers the Android app instead.
            const ico = updateRow.querySelector('.material-icons-round');
            if (ico) ico.textContent = native ? 'system_update_alt' : 'download';
            const lbl = updateRow.querySelector('.aprof-label');
            if (lbl) {
                const key = native ? 'prof_update' : 'prof_get_app';
                lbl.setAttribute('data-lang-key', key);
                const lang = localStorage.getItem('mess_lang') || 'en';
                const text = lang === 'bn' ? this._bnText(key) : this._translations[key];
                if (text) lbl.textContent = text;
            }
            // Web only: open the Android app page in the same tab. The app keeps
            // its markup handler (App.checkUpdate) untouched.
            if (!native) updateRow.onclick = () => { window.location.href = 'https://u2l.ai/MessManager'; };
        }
        // Auto Update is app-only: only the APK can install its own update, so
        // the browser build hides the row entirely.
        if (autoRow) autoRow.style.display = native ? 'flex' : 'none';
        // Native: the row shows "Update available" + a purple "!" badge when the
        // last Drive scan found a newer build (see _refreshUpdateBadge).
        if (native) this._setUpdateRowState(!!(this._storedUpdateState() || {}).available);
    },

    /* ---------- Update App row · "Update available" state ---------- */

    /* Last Drive scan result, kept in localStorage so the row keeps its
       "Update available" label across restarts (the scan itself is throttled).
       `build` is the build the scan compared against, so a scan made before the
       app was updated can never keep the badge on afterwards. */
    _saveUpdateState(info) {
        try {
            localStorage.setItem('mess_update_state', JSON.stringify({
                available: !!(info && info.available),
                name: (info && info.latestName) || '',
                build: (info && info.current) || 0,
                at: Date.now()
            }));
        } catch (e) { /* storage unavailable */ }
    },

    // Stored scan result, or null when there is none / it is over a day old.
    _storedUpdateState() {
        try {
            const st = JSON.parse(localStorage.getItem('mess_update_state') || 'null');
            if (!st || !st.at || Date.now() - st.at > 24 * 60 * 60 * 1000) return null;
            return st;
        } catch (e) { return null; }
    },

    /* Native Settings row: "Update available" + badge when a newer build
       exists, plain "Update App" otherwise. The web row is "Download App" and
       never takes this state. */
    _setUpdateRowState(available) {
        if (!this._isNativeApp()) return;
        const row = document.getElementById('row-update-app');
        if (!row) return;
        const key = available ? 'prof_update_available' : 'prof_update';
        const lbl = row.querySelector('.aprof-label');
        if (lbl) {
            lbl.setAttribute('data-lang-key', key);
            const lang = localStorage.getItem('mess_lang') || 'en';
            const text = lang === 'bn' ? this._bnText(key) : this._translations[key];
            if (text) lbl.textContent = text;
        }
        let badge = row.querySelector('.aprof-update-badge');
        if (available && !badge) {
            badge = document.createElement('span');
            badge.className = 'aprof-update-badge';
            badge.textContent = '!';
            row.insertBefore(badge, row.querySelector('.aprof-chevron'));
        } else if (!available && badge) {
            badge.remove();
        }
    },

    /* Opening Settings refreshes that state (native only, at most once every 10
       minutes) so the badge is right without tapping the row. */
    async _refreshUpdateBadge() {
        if (!this._isNativeApp()) return;
        const stored = this._storedUpdateState();
        const current = await this._currentBuild();
        // A scan made against a different installed build is stale (the app was
        // updated since), so it must not keep saying "Update available".
        const usable = !!stored && (!stored.build || stored.build === current);
        this._setUpdateRowState(!!(usable && stored.available));
        let due = true;
        try {
            const last = parseInt(localStorage.getItem('mess_update_row_scan') || '0', 10) || 0;
            due = Date.now() - last > 10 * 60 * 1000;
        } catch (e) { /* storage unavailable */ }
        if (usable && !due) return;
        try { localStorage.setItem('mess_update_row_scan', String(Date.now())); } catch (e) {}
        const info = await this._scanDriveForUpdate();
        if (info && info.ok) {
            this._saveUpdateState(info);
            this._setUpdateRowState(info.available);
        }
    },
    /* ---------- Electricity card · DESCO / NESCO ---------- */
    _elecCfg: null,
    _elecDefault() {
        return { enabled: false, provider: 'desco', number: '', user: '', password: '', balance: null, updatedAt: null, lowThreshold: 200, userEnabled: false };
    },
    async loadElectricity() {
        if (!this.messId) return this._elecDefault();
        let saved = null;
        try {
            const settings = await this._dbGet(`messes/${this.messId}/settings`, 'settings');
            saved = settings && settings.electricity ? settings.electricity : null;
        } catch (e) { /* offline */ }
        if (saved && !localStorage.getItem('elecCardOffDefault') && saved.userEnabled !== true) {
            try { localStorage.setItem('elecCardOffDefault', '1'); } catch (e) {}
            saved.enabled = false;
            saved.userEnabled = false;
            try { await db.ref(`messes/${this.messId}/settings/electricity`).update({ enabled: false, userEnabled: false }); } catch (e) {}
        }
        this._elecCfg = Object.assign(this._elecDefault(), saved || {});
        this.applyElectricityCard();
        this._maybeSyncElectricity();
        return this._elecCfg;
    },
    // Re-runs the dashboard calculation (Meal, Utility, balances, tables) from
    // the shared mess data. Read-only, so every joined member can use it.
    async refreshDashboardTotals() {
        if (!this.messId) return;
        if (this._dashRefreshing) { this.toast('Updating...', 'info'); return; }
        this._dashRefreshing = true;
        this.toast('Updating...', 'info');
        try {
            await this.loadDashboard();
            this.toast('Updated', 'success');
        } catch (e) {
            this.toast('Could not refresh', 'error');
        }
        this._dashRefreshing = false;
    },

    applyElectricityCard() {
        const cfg = this._elecCfg || this._elecDefault();
        const bn = (localStorage.getItem('mess_lang') || 'en') === 'bn';
        const card = document.getElementById('dash-elec-card');
        if (card) {
            card.style.display = cfg.enabled === false ? 'none' : '';
            const prov = document.getElementById('dash-elec-provider');
            if (prov) prov.textContent = cfg.provider === 'nesco' ? 'NESCO' : 'DESCO';
            const num = document.getElementById('dash-elec-number');
            if (num) num.textContent = cfg.number ? this._toEnDigits(cfg.number) : (bn ? 'যুক্ত করুন' : 'Add meter');
            const bal = document.getElementById('dash-elec-balance');
            if (bal) {
                bal.textContent = cfg.balance === null || cfg.balance === undefined || cfg.balance === '' ? '৳ —' : '৳ ' + this.fmtNum(cfg.balance);
                const hasBal = cfg.balance !== null && cfg.balance !== undefined && cfg.balance !== '';
                const low = hasBal && Number(cfg.balance) < Number(cfg.lowThreshold || 200);
                bal.classList.toggle('low', low);
                bal.classList.toggle('pos', hasBal && !low);
                bal.classList.toggle('neg', low);
            }
        }
        const chk = document.getElementById('prof-elec-card');
        if (chk) chk.checked = cfg.enabled !== false;
    },
    async showElectricityDetails(skipSync) {
        const cfg = this._elecCfg || await this.loadElectricity();
        if (!cfg || !cfg.number) { this.manageElectricity(); return; }
        this._elecDetailsOpen = true;
        if (!this._elecUsageTab) this._elecUsageTab = cfg.provider === 'nesco' ? 'monthly' : 'daily';
        if (!this._elecUsageMetric) this._elecUsageMetric = 'taka';
        const info = cfg.info || {};
        const daily = Array.isArray(cfg.daily) ? cfg.daily : [];
        const monthly = Array.isArray(cfg.monthly) ? cfg.monthly : [];
        const history = Array.isArray(cfg.history) ? cfg.history : [];
        const prov = cfg.provider === 'nesco' ? 'NESCO' : 'DESCO';

        const rows = [];
        const add = (label, value) => { if (value) rows.push(`<tr><td>${label}</td><td>${this.esc(value)}</td></tr>`); };
        if (cfg.provider === 'nesco') {
            add('Name', info.name);
            add('Address', info.address);
            add('Mobile', info.mobile);
            add('Office', info.office);
            add('Meter', info.meter);
            add('Sanctioned load', info.load);
            add('Tariff', info.tariff);
            add('Meter type', info.meterType);
            add('Status', info.status);
            add('Install date', info.installDate);
            add('Minimum recharge', info.minRecharge);
        } else {
            add('Name', info.name);
            add('Account', info.account || cfg.number);
            add('Meter', info.meter);
            add('Route', info.route);
            add('Sanctioned load', info.load);
            add('Tariff', info.tariff);
            add('Phase', info.phase);
            add('Status', info.status);
        }

        let avg = null;
        if (cfg.provider === 'desco' && daily.length) {
            const last = daily.slice(-7).map(d => Number(d.taka) || 0);
            if (last.length) avg = Math.round(last.reduce((s, v) => s + v, 0) / Math.min(7, last.length));
        }

        const now = new Date();
        const thisKey = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
        const lm = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lastKey = lm.getFullYear() + '-' + String(lm.getMonth() + 1).padStart(2, '0');
        const sumDays = key => {
            const days = daily.filter(d => String(d.date || '').slice(0, 7) === key);
            if (!days.length) return null;
            return {
                taka: days.reduce((s, d) => s + (Number(d.taka) || 0), 0),
                kwh: days.reduce((s, d) => s + (Number(d.kwh) || 0), 0)
            };
        };
        const monthRow = key => {
            const m = monthly.find(x => String(x.month || '').slice(0, 7) === key);
            return m ? { taka: Number(m.taka) || 0, kwh: Number(m.kwh) || 0 } : null;
        };
        const dThis = sumDays(thisKey);
        const thisTot = (dThis && (dThis.taka || dThis.kwh)) ? dThis : (monthRow(thisKey) || dThis);
        const lastTot = monthRow(lastKey) || sumDays(lastKey);

        const totalUseHtml = (thisTot || lastTot) ? `
            <section class="ed-card">
                <h3 class="ed-center">Total use</h3>
                <table class="ed-list"><tbody>
                    <tr><td>This month</td><td class="ed-right-num"><strong>৳${this._money(thisTot ? thisTot.taka : 0)}</strong></td><td class="ed-right-num">${this._units(thisTot ? thisTot.kwh : 0)}</td></tr>
                    <tr><td>Last month</td><td class="ed-right-num"><strong>৳${this._money(lastTot ? lastTot.taka : 0)}</strong></td><td class="ed-right-num">${this._units(lastTot ? lastTot.kwh : 0)}</td></tr>
                </tbody></table>
            </section>` : '';

        let tab = this._elecUsageTab;
        const hasDaily = daily.some(d => Number(d.kwh) || Number(d.taka));
        const hasMonthly = monthly.some(m => Number(m.kwh) || Number(m.taka));
        if (tab === 'daily' && !hasDaily && hasMonthly) tab = 'monthly';
        if (tab === 'monthly' && !hasMonthly && hasDaily) tab = 'daily';
        const metric = this._elecUsageMetric;
        const usageHtml = (hasDaily || hasMonthly) ? `
            <section class="ed-card">
                <div class="ed-usage-head">
                    <h3 class="ed-left">Usage</h3>
                    <div class="ed-tabs">
                        <button type="button" class="ed-tab${tab === 'daily' ? ' active' : ''}" onclick="App.elecUsageTab('daily')">Daily</button>
                        <button type="button" class="ed-tab${tab === 'monthly' ? ' active' : ''}" onclick="App.elecUsageTab('monthly')">Monthly</button>
                    </div>
                </div>
                <div class="ed-tabs ed-metric">
                    <button type="button" class="ed-tab${metric === 'unit' ? ' active' : ''}" onclick="App.elecUsageMetric('unit')">Energy (kWh)</button>
                    <button type="button" class="ed-tab${metric === 'taka' ? ' active' : ''}" onclick="App.elecUsageMetric('taka')">Cost (Tk)</button>
                </div>
                <div class="ed-chart-wrap"><canvas id="chElecUsage"></canvas><div class="chart-tip" id="elecUsageTip" hidden></div></div>
                <div class="ed-legend" id="elecUsageLegend"></div>
            </section>` : '';

        let historyHtml = '';
        if (history.length) {
            if (cfg.provider === 'nesco') {
                historyHtml = `
                <section class="ed-card">
                    <h3 class="ed-center">Recharge History</h3>
                    <div class="ed-tbl-scroll"><table class="ed-hist">
                        <thead><tr><th>Date</th><th>Total</th><th>Method</th></tr></thead>
                        <tbody>${this._elecHistRows(history, 'nesco', 60)}</tbody>
                    </table></div>
                </section>`;
            } else {
                historyHtml = `
                <section class="ed-card">
                    <h3 class="ed-center">Recharge History</h3>
                    <div class="ed-tbl-scroll"><table class="ed-hist">
                        <thead><tr><th>Date</th><th>Token</th><th>Total</th><th>Energy Amount</th><th>Energy (kWh)</th><th>Meter Rent</th><th>Demand Charge</th><th>VAT</th><th>Rebate</th><th>Status</th></tr></thead>
                        <tbody>${this._elecHistRows(history, 'desco', 60)}</tbody>
                    </table></div>
                </section>`;
            }
        }

        if (!skipSync) this.navigate('electricity');
        const pageEl = document.getElementById('page-electricity');
        if (!pageEl) return;
        pageEl.innerHTML = `<div class="ed-page">
            <div class="ed-head">
                <h2>Electricity Details</h2>
                <div class="ed-head-actions">
                    <button class="ed-head-btn" onclick="App.refreshElectricityDetails()" title="Refresh"><span class="material-icons-round">refresh</span></button>
                    <button class="ed-head-btn" onclick="App.manageElectricity()" title="Edit"><span class="material-icons-round">edit</span></button>
                </div>
            </div>
            <section class="ed-card ed-hero">
                <div class="ed-hero-top"><span>Remaining balance</span><span><b>${prov}</b> · ${this.esc(cfg.number)}</span></div>
                <div class="ed-balance${cfg.balance !== null && cfg.balance !== undefined && cfg.balance !== '' ? (Number(cfg.balance) < Number(cfg.lowThreshold || 200) ? ' low neg' : ' pos') : ''}">৳${cfg.balance === null || cfg.balance === undefined ? '—' : this._money(cfg.balance)}</div>
                <div class="ed-meta">
                    <span>Meter: ${this.esc(info.meter || cfg.number)}</span>
                    ${avg !== null ? `<span>Avg. Daily Cost: ৳${this.fmtNum(avg)}</span>` : ''}
                    <span>Updated ${this.esc(this._ago(cfg.updatedAt))}</span>
                </div>
            </section>
            ${rows.length ? `<section class="ed-card"><h3 class="ed-center">Customer info</h3><table class="ed-list"><tbody>${rows.join('')}</tbody></table></section>` : ''}
            ${totalUseHtml}
            ${usageHtml}
            ${historyHtml}
            ${!rows.length && !totalUseHtml && !usageHtml && !historyHtml ? `<p class="empty-state" style="padding:10px 0;font-size:13px">Tap Refresh to load the meter details.</p>` : ''}
        </div>`;
        this._renderElecUsageChart();
        if (!skipSync) this._maybeSyncElectricity(cfg.provider === 'desco' && (!cfg.daily || !cfg.daily.length));
    },
    elecUsageTab(tab) { this._elecUsageTab = tab; this._elecUsageSel = null; this.showElectricityDetails(true); },
    elecUsageMetric(metric) { this._elecUsageMetric = metric; this.showElectricityDetails(true); },
    elecUsagePick(i) { this._elecUsageSel = i; this.showElectricityDetails(true); },

    /* ---- Usage chart: canvas port of Meter Manager (portal style) ---- */
    _barNum(v) {
        const n = Math.round((Number(v) || 0) * 100) / 100;
        const s = n.toFixed(2).replace(/\.?0+$/, '');
        return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    },
    _niceStep(raw) {
        if (!(raw > 0)) return 1;
        const p = Math.pow(10, Math.floor(Math.log10(raw)));
        const n = raw / p;
        return (n <= 1 ? 1 : n <= 1.5 ? 1.5 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 3 ? 3 : n <= 4 ? 4 : n <= 5 ? 5 : n <= 7.5 ? 7.5 : 10) * p;
    },
    _roundTopRect(ctx, x, y, w, h, r) {
        r = Math.max(0, Math.min(r, w / 2, h));
        ctx.beginPath();
        ctx.moveTo(x, y + h);
        ctx.lineTo(x, y + r);
        ctx.arcTo(x, y, x + r, y, r);
        ctx.lineTo(x + w - r, y);
        ctx.arcTo(x + w, y, x + w, y + r, r);
        ctx.lineTo(x + w, y + h);
        ctx.closePath();
    },
    _elecChartItems(tab) {
        const cfg = this._elecCfg || {};
        const out = [];
        if (tab === 'monthly') {
            const byMonth = {};
            (Array.isArray(cfg.monthly) ? cfg.monthly : []).forEach(m => {
                byMonth[String(m.month || '').slice(0, 7)] = { kwh: Number(m.kwh) || 0, taka: Number(m.taka) || 0 };
            });
            const now = new Date();
            for (let i = 11; i >= 0; i--) {
                const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
                const key = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
                const r = byMonth[key];
                out.push({
                    label: dt.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }),
                    full: dt.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }),
                    kwh: r ? r.kwh : 0, taka: r ? r.taka : 0, gap: !r, boundary: false
                });
            }
            return out;
        }
        const daily = (Array.isArray(cfg.daily) ? cfg.daily : []).slice()
            .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        if (!daily.length) return out;
        const byDate = {};
        daily.forEach(d => {
            byDate[String(d.date || '').slice(0, 10)] = { kwh: Number(d.kwh) || 0, taka: Number(d.taka) || 0 };
        });
        let start = new Date(String(daily[0].date).slice(0, 10) + 'T00:00:00');
        const lastRead = new Date(String(daily[daily.length - 1].date).slice(0, 10) + 'T00:00:00');
        // Keep showing the days that have already passed (or today) after the
        // last reading, so they appear as "No reading" dots like Meter Manager.
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const end = lastRead > today ? lastRead : today;
        // Show at most the last 62 days, always keeping today in view.
        if (Math.round((end - start) / 86400000) + 1 > 62) {
            start = new Date(end.getTime() - 61 * 86400000);
        }
        for (let dt = new Date(start); dt <= end; dt.setDate(dt.getDate() + 1)) {
            const key = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
            const r = byDate[key];
            out.push({
                label: String(dt.getDate()),
                full: dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),
                kwh: r ? r.kwh : 0, taka: r ? r.taka : 0, gap: !r, boundary: key.slice(8, 10) === '01'
            });
        }
        return out;
    },
    _renderElecUsageChart() {
        const canvas = document.getElementById('chElecUsage');
        if (!canvas) return;
        const items = this._elecChartItems(this._elecUsageTab);
        const legend = document.getElementById('elecUsageLegend');
        if (!items.length) { if (legend) legend.innerHTML = ''; return; }
        const metric = this._elecUsageMetric;
        const vals = items.map(x => Number(metric === 'taka' ? x.taka : x.kwh) || 0);
        const maxV = Math.max.apply(null, vals.concat([1]));
        const gStep = this._niceStep(maxV / 4);
        const top = gStep * 4;
        const padL = 14, padR = 14, padT = 58, padB = 30;
        const n = items.length;
        const SLOT_MIN = 58;
        const dpr = window.devicePixelRatio || 1;
        const holder = canvas.parentElement;
        const cw = holder ? holder.clientWidth : 0;
        if (!cw) return;
        const w = Math.max(cw, Math.round(n * SLOT_MIN + padL + padR));
        const h = 280;
        canvas.style.width = w + 'px';
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.height = h + 'px';
        if (!canvas._seen) {
            canvas._seen = 1;
            const toEnd = () => { holder.scrollLeft = holder.scrollWidth - holder.clientWidth; };
            toEnd();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(toEnd);
            setTimeout(toEnd, 60);
            setTimeout(toEnd, 250);
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const css = getComputedStyle(document.body);
        const txt2 = css.getPropertyValue('--text-secondary').trim() || '#8a93a0';
        const grid = css.getPropertyValue('--border').trim() || '#e6e9ef';
        const txt = css.getPropertyValue('--text').trim() || '#14181f';
        const series = css.getPropertyValue('--chart-bar').trim() || '#2f7de3';
        const neutral = txt2;
        const iw = w - padL - padR, ih = h - padT - padB;
        const slot = iw / Math.max(1, n);
        const bw = Math.min(30, slot * 0.52);
        const y0 = padT + ih;
        const yFor = v => y0 - (Math.max(0, v) / top) * ih;
        const cx = i => padL + slot * (i + 0.5);
        this._elecGeom = { padL: padL, slot: slot, n: n, w: w, y0: y0, yFor: yFor, cx: cx };

        ctx.textBaseline = 'alphabetic';
        for (let i = 0; i <= 4; i++) {
            const y = yFor(gStep * i);
            ctx.strokeStyle = grid;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(padL, Math.round(y) + 0.5);
            ctx.lineTo(w - padR, Math.round(y) + 0.5);
            ctx.stroke();
        }

        if (this._elecUsageTab === 'daily') {
            items.forEach((it, i) => {
                if (!it.boundary || i === 0) return;
                const x = Math.round(padL + slot * i) + 0.5;
                ctx.save();
                ctx.strokeStyle = neutral;
                ctx.globalAlpha = 0.7;
                ctx.lineWidth = 1;
                ctx.setLineDash([3, 3]);
                ctx.beginPath();
                ctx.moveTo(x, padT - 6);
                ctx.lineTo(x, y0);
                ctx.stroke();
                ctx.restore();
            });
        }

        items.forEach((it, i) => {
            ctx.globalAlpha = (this._elecUsageSel != null && this._elecUsageSel !== i) ? 0.38 : 1;
            if (it.gap) {
                ctx.fillStyle = neutral;
                ctx.beginPath();
                ctx.arc(cx(i), y0 - 4, 2.6, 0, Math.PI * 2);
                ctx.fill();
                ctx.globalAlpha = 1;
                return;
            }
            const v = vals[i];
            const y = yFor(v);
            const bh = Math.max(0, y0 - y);
            const x = cx(i) - bw / 2;
            ctx.fillStyle = series;
            if (bh < 2) {
                ctx.fillRect(x, y0 - 2, bw, 2);
            } else {
                this._roundTopRect(ctx, x, y, bw, bh, 4);
                ctx.fill();
            }
            if (v > 0) {
                ctx.fillStyle = txt;
                ctx.font = '600 11.5px sans-serif';
                ctx.textAlign = 'center';
                ctx.fillText(metric === 'taka' ? '৳' + this._barNum(v) : this._units(v), cx(i), y - 8);
            }
            ctx.globalAlpha = 1;
        });

        ctx.globalAlpha = 1;
        ctx.fillStyle = txt2;
        ctx.font = '11.5px sans-serif';
        ctx.textAlign = 'center';
        items.forEach((it, i) => { ctx.fillText(it.label, cx(i), h - 11); });

        if (legend) {
            const parts = [];
            if (this._elecUsageTab === 'daily' && items.some(x => x.boundary)) parts.push('<span><span class="dash-swatch"></span>Month reset</span>');
            if (items.some(x => x.gap)) parts.push('<span><span class="dot round"></span>No reading</span>');
            legend.innerHTML = parts.join('');
            legend.style.display = parts.length ? '' : 'none';
        }

        let dx0 = 0, dy0 = 0;
        canvas.onpointerdown = e => { dx0 = e.clientX; dy0 = e.clientY; };
        canvas.onpointerup = e => {
            const g = this._elecGeom;
            if (!g) return;
            if (Math.abs(e.clientX - dx0) > 12 || Math.abs(e.clientY - dy0) > 12) return;
            const rect = canvas.getBoundingClientRect();
            const x = e.clientX - rect.left;
            let i = Math.floor((x - g.padL) / g.slot);
            if (x < g.padL || i < 0 || i >= g.n) i = -1;
            this._elecUsageSel = (i === -1 || this._elecUsageSel === i) ? null : i;
            this._renderElecUsageChart();
        };
        this._showElecUsageTip();
    },
    _showElecUsageTip() {
        const tip = document.getElementById('elecUsageTip');
        const g = this._elecGeom;
        if (!tip) return;
        if (this._elecUsageSel == null || !g) { tip.hidden = true; return; }
        const it = this._elecChartItems(this._elecUsageTab)[this._elecUsageSel];
        if (!it) { tip.hidden = true; return; }
        tip.innerHTML = '<div class="t-month">' + this.esc(it.full) + '</div>'
            + '<div class="t-row"><span>Energy</span><b>' + this.esc(it.gap ? '–' : this._units(it.kwh)) + '</b></div>'
            + '<div class="t-row"><span>Cost</span><b>' + this.esc(it.gap ? '–' : '৳' + this._money(it.taka)) + '</b></div>';
        tip.hidden = false;
        const v = Number(this._elecUsageMetric === 'taka' ? it.taka : it.kwh) || 0;
        const barTop = it.gap ? g.y0 - 4 : g.yFor(v);
        const tw = tip.offsetWidth, th = tip.offsetHeight;
        let left = g.cx(this._elecUsageSel);
        left = Math.min(Math.max(left, tw / 2 + 4), g.w - tw / 2 - 4);
        let top = barTop - 10 - th;
        if (top < 0) top = 0;
        tip.style.left = Math.round(left) + 'px';
        tip.style.top = Math.round(top) + 'px';
    },
    async refreshElectricityDetails() {
        this._elecUsageTab = 'daily';
        this._elecUsageMetric = 'taka';
        this._elecUsageSel = null;
        await this.syncElectricity(true);
    },
    async manageElectricity() {
        if (!this.checkPerm('elecManage')) return;
        this._elecDetailsOpen = false;
        const cfg = this._elecCfg || await this.loadElectricity();
        const bn = (localStorage.getItem('mess_lang') || 'en') === 'bn';
        const provider = cfg.provider === 'nesco' ? 'nesco' : 'desco';
        this._elecProvider = provider;
        document.getElementById('modal-title').textContent = bn ? 'বিদ্যুৎ অ্যাকাউন্ট' : 'Electricity Account';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group"><label>${bn ? 'প্রদানকারী' : 'Provider'}</label>
                <div class="elec-provider-btns">
                    <button type="button" class="elec-provider-btn ${provider === 'desco' ? 'active' : ''}" data-prov="desco" onclick="App.electricityProviderChange('desco')">DESCO</button>
                    <button type="button" class="elec-provider-btn ${provider === 'nesco' ? 'active' : ''}" data-prov="nesco" onclick="App.electricityProviderChange('nesco')">NESCO</button>
                </div>
            </div>
            <div class="form-group"><label>${bn ? 'অ্যাকাউন্ট বা মিটার নম্বর' : 'Account or meter number'}</label>
                <input type="text" id="elec-number" inputmode="numeric" maxlength="14" value="${this.esc(this._toEnDigits(cfg.number || ''))}" placeholder="${bn ? '৮ অঙ্কের অ্যাকাউন্ট বা ১২ অঙ্কের মিটার' : '8-digit account or 12-digit meter'}">
            </div>
            <div id="elec-desco-fields" style="${provider === 'nesco' ? 'display:none' : ''}">
                <div class="form-group"><label>${bn ? 'DESCO ইউজার আইডি' : 'DESCO User ID'}</label>
                    <input type="text" id="elec-user" value="" placeholder="${cfg.user ? (bn ? 'সংরক্ষিত · পরিবর্তন করতে লিখুন' : 'Saved · type to change') : ''}" autocomplete="off">
                </div>
                <div class="form-group"><label>${bn ? 'DESCO পাসওয়ার্ড' : 'DESCO Password'}</label>
                    <input type="password" id="elec-pass" value="" placeholder="${cfg.password ? (bn ? 'সংরক্ষিত · পরিবর্তন করতে লিখুন' : 'Saved · type to change') : ''}" autocomplete="new-password">
                </div>
            </div>
            <div class="form-group"><label>${bn ? 'সর্বনিম্ন ব্যালেন্স সতর্কতা' : 'Low balance threshold'}</label>
                <input type="number" id="elec-low" inputmode="numeric" min="0" step="1" value="${Number(cfg.lowThreshold || 200)}" placeholder="200">
            </div>`;
        document.getElementById('modal-footer').innerHTML = `<div class="dep-footer-btns">
            <button class="btn-modal-cancel" onclick="App.closeModal()">${bn ? 'বাতিল' : 'Cancel'}</button>
            <button class="btn-modal-add" onclick="App.saveElectricity()">${bn ? 'সংরক্ষণ' : 'Save'}</button>
        </div>`;
        this.openModal();
    },
    electricityProviderChange(provider) {
        this._elecProvider = provider === 'nesco' ? 'nesco' : 'desco';
        document.querySelectorAll('.elec-provider-btn').forEach(b => b.classList.toggle('active', b.dataset.prov === this._elecProvider));
        const fields = document.getElementById('elec-desco-fields');
        if (fields) fields.style.display = this._elecProvider === 'desco' ? '' : 'none';
    },
    async saveElectricity() {
        if (!this.messId) return;
        if (!this.checkPerm('elecManage')) return;
        const bn = (localStorage.getItem('mess_lang') || 'en') === 'bn';
        const provider = this._elecProvider === 'nesco' ? 'nesco' : 'desco';
        const number = this._toEnDigits((document.getElementById('elec-number').value || '').trim()).replace(/\D/g, '');
        if (!number) { this.toast(bn ? 'অ্যাকাউন্ট বা মিটার নম্বর দিন' : 'Enter the account or meter number', 'error'); return; }
        if (provider === 'desco' && !/^(\d{8}|\d{12})$/.test(number)) { this.toast(bn ? 'DESCO: ৮ অঙ্কের অ্যাকাউন্ট বা ১২ অঙ্কের মিটার নম্বর দিন' : 'DESCO: enter an 8-digit account or 12-digit meter number', 'error'); return; }
        if (provider === 'nesco' && !/^\d{8,11}$/.test(number)) { this.toast(bn ? 'NESCO: ৮–১১ অঙ্কের কনজিউমার নম্বর দিন' : 'NESCO: enter an 8–11 digit consumer number', 'error'); return; }
        const prev = this._elecCfg || {};
        const sameMeter = prev.provider === provider && String(prev.number || '') === number;
        const typedUser = provider === 'desco' ? (document.getElementById('elec-user').value || '').trim() : '';
        const typedPass = provider === 'desco' ? (document.getElementById('elec-pass').value || '') : '';
        if (provider === 'desco' && ((typedUser && !typedPass) || (!typedUser && typedPass))) {
            this.toast(bn ? 'DESCO ইমেইল/মোবাইল ও পাসওয়ার্ড দুটোই দিন' : 'Enter both the DESCO login and password', 'error');
            return;
        }
        /* The form opens blank; empty fields keep the saved credentials. */
        const keepCreds = provider === 'desco' && sameMeter && !!prev.user && !!prev.password;
        const login = typedUser || (keepCreds ? prev.user : '');
        const password = typedPass || (keepCreds ? prev.password : '');
        const lowEl = document.getElementById('elec-low');
        const lowThreshold = Math.max(0, Math.round(Number(lowEl && lowEl.value)) || 200);
        const cfg = Object.assign({}, prev, {
            enabled: prev.userEnabled === true,
            provider, number, user: login, password, lowThreshold,
            balance: sameMeter && prev.balance !== undefined ? prev.balance : null,
            updatedAt: Date.now()
        });
        try {
            await db.ref(`messes/${this.messId}/settings/electricity`).set(cfg);
            this._elecCfg = cfg;
            const cached = this._cacheGet('settings') || {};
            cached.electricity = cfg;
            this._cacheSet('settings', cached);
            this.closeModal();
            this.applyElectricityCard();
            this.toast(bn ? 'সংরক্ষণ হয়েছে' : 'Electricity account saved', 'success');
            if (this.currentPage === 'electricity') this.showElectricityDetails(true);
            if (this._capHttp()) this.syncElectricity(true);
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },
    async toggleElectricityCard(checked) {
        if (!this.messId) return;
        if (!this.checkPerm('elecManage')) return;
        this._elecCfg = Object.assign(this._elecDefault(), this._elecCfg || {}, { enabled: !!checked, userEnabled: !!checked });
        this.applyElectricityCard();
        try {
            await db.ref(`messes/${this.messId}/settings/electricity`).update({ enabled: !!checked, userEnabled: !!checked });
            const cached = this._cacheGet('settings') || {};
            cached.electricity = Object.assign({}, cached.electricity || {}, { enabled: !!checked });
            this._cacheSet('settings', cached);
            const bn = (localStorage.getItem('mess_lang') || 'en') === 'bn';
            if (checked && this._capHttp()) this.syncElectricity(false);
            this.toast(checked ? (bn ? 'বিদ্যুৎ কার্ড দেখানো হচ্ছে' : 'Electricity card shown') : (bn ? 'বিদ্যুৎ কার্ড লুকানো হয়েছে' : 'Electricity card hidden'), 'info');
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },
    /* ---------- Live meter balance · Android only ----------
       Same collection logic as Meter Manager: the DESCO portal v2 is called
       with the saved portal login (accounts → balance), and the NESCO
       customer panel is driven with its session cookie + CSRF token.
       Browsers cannot reach either portal (CORS / session cookies), so the
       requests go through Capacitor's native HTTP bridge. */
    _capHttp() {
        const C = window.Capacitor;
        if (!C || !C.isNativePlatform || !C.isNativePlatform()) return null;
        return (C.Plugins && C.Plugins.CapacitorHttp) || null;
    },
    async _nativeHttp(opts) {
        const http = this._capHttp();
        if (!http) throw new Error('Native HTTP unavailable');
        return await http.request(Object.assign({ connectTimeout: 20000, readTimeout: 30000 }, opts));
    },
    _jsonPayload(res) {
        let body = res ? res.data : null;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { return null; } }
        return body && typeof body === 'object' && body.data !== undefined ? body.data : body;
    },
    _unhtml(s) {
        return String(s || '')
            .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ')
            .trim();
    },
    _money(v) {
        return (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    },
    _units(v) {
        const n = Math.round((Number(v) || 0) * 100) / 100;
        return (Number.isInteger(n) ? String(n) : String(n)) + ' kWh';
    },
    _ago(ts) {
        if (!ts) return 'never';
        const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
        if (s < 60) return 'just now';
        const m = Math.round(s / 60);
        if (m < 60) return m + (m === 1 ? ' min ago' : ' mins ago');
        const h = Math.round(m / 60);
        if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
        const d = Math.round(h / 24);
        return d + (d === 1 ? ' day ago' : ' days ago');
    },
    _descoKwh(taka) {
        const amt = Number(taka) || 0;
        if (amt <= 0) return 0;
        const tiers = [{ kwh: 75, rate: 6.18 }, { kwh: 125, rate: 8.50 }, { kwh: 100, rate: 9.10 }, { kwh: 100, rate: 9.62 }, { kwh: 200, rate: 15.01 }, { kwh: Infinity, rate: 17.75 }];
        let remaining = amt, total = 0;
        for (const t of tiers) {
            const cost = t.kwh * t.rate;
            if (remaining < cost) { total += remaining / t.rate; break; }
            total += t.kwh; remaining -= cost;
        }
        return Math.round(total * 100) / 100;
    },
    _histDate(v) {
        if (!v) return '—';
        const d = new Date(String(v).replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(v);
        return d.toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
    },
    // Fixed 4-line date cell: "Wednesday," / "18 November" / "2026," / "2:08:27 PM"
    _histDateLong(v) {
        if (!v) return '—';
        const d = new Date(String(v).replace(' ', 'T'));
        if (isNaN(d.getTime())) return this.esc(String(v));
        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
        let h = d.getHours();
        const ap = h >= 12 ? 'PM' : 'AM';
        h = h % 12 || 12;
        const mm = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        return `${days[d.getDay()]},<br>${d.getDate()} ${months[d.getMonth()]}<br>${d.getFullYear()},<br>${h}:${mm}:${ss} ${ap}`;
    },
    /* Recharge history grouped by calendar month, Meter Manager style: each
       finished month opens with a bold total row; the running month does not. */
    _histMonthKey(v) {
        const d = new Date(String(v || '').replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(v || '').slice(0, 7);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    },
    _histMonthLabel(v) {
        const d = new Date(String(v || '').replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(v || '');
        return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    },
    _elecHistRows(list, provider, max) {
        const now = new Date();
        const runningKey = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
        const rows = (list || []).slice(0, max || 60);
        // Keep the oldest visible month whole so its total row is not partial.
        if (rows.length === max && list.length > max) {
            const edgeKey = this._histMonthKey(rows[rows.length - 1].date);
            for (let i = max; i < list.length && this._histMonthKey(list[i].date) === edgeKey; i++) rows.push(list[i]);
        }
        const groups = [];
        rows.forEach(r => {
            const key = this._histMonthKey(r.date);
            const last = groups[groups.length - 1];
            if (last && last.key === key) last.rows.push(r);
            else groups.push({ key: key, rows: [r] });
        });
        const out = [];
        groups.forEach(g => {
            if (g.key && g.key !== runningKey) {
                const label = this.esc(this._histMonthLabel(g.rows[0].date)) + ' Total';
                if (provider === 'nesco') {
                    const total = g.rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
                    out.push(`<tr class="hist-month-total"><td colspan="2">${label}</td><td><strong>৳${this._money(total)}</strong></td></tr>`);
                } else {
                    const sum = { total: 0, amount: 0, kwh: 0, rent: 0, charge: 0, vat: 0, rebate: 0 };
                    g.rows.forEach(r => {
                        sum.total += Number(r.total) || 0;
                        sum.amount += Number(r.amount) || 0;
                        sum.kwh += Number(r.kwh) || this._descoKwh(r.amount);
                        sum.rent += Number(r.rent) || 0;
                        sum.charge += Number(r.charge) || 0;
                        sum.vat += Number(r.vat) || 0;
                        sum.rebate += Number(r.rebate) || 0;
                    });
                    out.push(`<tr class="hist-month-total"><td colspan="2">${label}</td><td><strong>৳${this._moneyShort(sum.total)}</strong></td><td>৳${this._money(sum.amount)}</td><td>${this._units(sum.kwh)}</td><td>৳${this._moneyShort(sum.rent)}</td><td>৳${this._moneyShort(sum.charge)}</td><td>৳${this._moneyShort(sum.vat)}</td><td>৳${this._moneyShort(sum.rebate)}</td><td>—</td></tr>`);
                }
            }
            g.rows.forEach(r => {
                if (provider === 'nesco') {
                    out.push(`<tr><td>${this.esc(this._histDate(r.date))}</td><td><strong>৳${this._money(r.amount)}</strong></td><td>${this.esc(r.method || '—')}</td></tr>`);
                } else {
                    out.push(`<tr>
                            <td class="ed-date">${this._histDateLong(r.date)}</td>
                            <td class="ed-token">${this._tokenLines(r.token)}</td>
                            <td><strong>৳${this._moneyShort(r.total)}</strong></td>
                            <td>৳${this._money(r.amount)}</td>
                            <td>${this._units(Number(r.kwh) || this._descoKwh(r.amount))}</td>
                            <td>৳${this._moneyShort(r.rent)}</td>
                            <td>৳${this._moneyShort(r.charge)}</td>
                            <td>৳${this._moneyShort(r.vat)}</td>
                            <td>৳${this._moneyShort(r.rebate)}</td>
                            <td class="${/success/i.test(String(r.status || '')) ? 'ed-ok' : (/fail/i.test(String(r.status || '')) ? 'ed-fail' : '')}">${this.esc(r.status || '—')}</td>
                        </tr>`);
                }
            });
        });
        return out.join('');
    },
    // Token printed in 4-digit lines, like the meter receipt.
    _tokenLines(token) {
        const t = String(token || '').replace(/\s+/g, '');
        if (!t) return '—';
        return (t.match(/.{1,4}/g) || [t]).map(g => this.esc(g)).join('<br>');
    },
    _moneyShort(v) {
        return (Number(v) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
    },
    _elecDateStr(offset) {
        const d = new Date(Date.now() + offset * 86400000);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    },
    _elecMonthStr(offset) {
        const d = new Date();
        d.setDate(1);
        d.setMonth(d.getMonth() + offset);
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    },
    _maybeSyncElectricity(force) {
        if (!this.messId || !this._capHttp()) return;
        const cfg = this._elecCfg;
        if (!cfg || !cfg.enabled || !cfg.number || this._elecSyncing) return;
        if (!force && cfg.updatedAt && Date.now() - cfg.updatedAt < 10 * 60 * 1000) return;
        this.syncElectricity(false);
    },
    // The mess id only arrives once sign-in/session restore has finished, so a
    // refresh tap right after the app opens used to be dropped silently. Wait
    // for it (bounded) instead of returning early.
    async _waitForMess(maxMs) {
        const limit = maxMs || 6000;
        const t0 = Date.now();
        while (!this.messId && Date.now() - t0 < limit) {
            await new Promise(r => setTimeout(r, 120));
        }
        return !!this.messId;
    },
    // App open / resume / pull-to-refresh: make sure the meter balance and the
    // recharge history are fetched even when the 10-minute throttle has not
    // expired yet. Any member of the mess can refresh — no permission needed.
    async _refreshElectricity(force) {
        if (!this._capHttp()) return;
        if (!await this._waitForMess()) return;
        if (!this._elecCfg) {
            try { await this.loadElectricity(); } catch (e) { /* offline */ }
        }
        this._maybeSyncElectricity(!!force);
    },
    async syncElectricity(notify) {
        const bn = (localStorage.getItem('mess_lang') || 'en') === 'bn';
        if (!await this._waitForMess()) {
            if (notify) this.toast(bn ? 'এখনও লোড হচ্ছে, আবার চেষ্টা করুন' : 'Still loading — try again', 'info');
            return;
        }
        if (!this._elecCfg) {
            try { await this.loadElectricity(); } catch (e) { /* offline */ }
        }
        const cfg = this._elecCfg;
        if (!cfg || !cfg.number) {
            if (notify) this.toast(bn ? 'প্রথমে অ্যাকাউন্ট যোগ করুন' : 'Add the account first', 'error');
            return;
        }
        if (!this._capHttp()) {
            if (notify) this.toast(bn ? 'লাইভ ব্যালেন্স শুধু অ্যান्ড্রয়েড অ্যাপে পাওয়া যায়' : 'Live balance is available in the Android app', 'info');
            return;
        }
        if (this._elecSyncing) {
            if (notify) this.toast(bn ? 'ব্যালেন্স আপডেট হচ্ছে...' : 'Updating Balance...', 'info');
            return;
        }
        this._elecSyncing = true;
        if (notify) this.toast(bn ? 'ব্যালেন্স আপডেট হচ্ছে...' : 'Updating Balance...', 'info');
        try {
            const result = cfg.provider === 'nesco' ? await this._nescoBalance(cfg) : await this._descoBalance(cfg);
            const balance = result && typeof result === 'object' ? result.balance : result;
            if (balance === null || balance === undefined || isNaN(balance)) throw new Error(bn ? 'ব্যালেন্স পাওয়া যায়নি' : 'No balance returned');
            cfg.balance = Math.round(balance * 100) / 100;
            cfg.updatedAt = Date.now();
            if (result && typeof result === 'object') {
                            if (result.info) cfg.info = result.info;
            if (result.history) cfg.history = result.history;
            if (result.daily) cfg.daily = result.daily;
            if (result.monthly) cfg.monthly = result.monthly;
            }
            this._elecCfg = cfg;
            const patch = { balance: cfg.balance, updatedAt: cfg.updatedAt };
            if (cfg.info) patch.info = cfg.info;
            if (cfg.history) patch.history = cfg.history;
            if (cfg.daily) patch.daily = cfg.daily;
            if (cfg.monthly) patch.monthly = cfg.monthly;
            try { await db.ref(`messes/${this.messId}/settings/electricity`).update(patch); } catch (e) {}
            const cached = this._cacheGet('settings') || {};
            cached.electricity = Object.assign({}, cached.electricity || {}, patch);
            this._cacheSet('settings', cached);
            this.applyElectricityCard();
            if (this._elecDetailsOpen && this.currentPage === 'electricity') this.showElectricityDetails(true);
            if (notify) this.toast((bn ? 'ব্যালেন্স আপডেট হয়েছে ৳ ' : 'Balance updated to ৳') + this.fmtNum(cfg.balance), 'success');
        } catch (e) {
            if (notify) this.toast(this.errText(e, bn ? 'ব্যালেন্স আনা যায়নি' : 'Could not fetch the balance'), 'error');
        } finally {
            this._elecSyncing = false;
        }
    },
    async _descoBalance(cfg) {
        const base = 'https://prepaid.desco.org.bd/api';
        const headers = { Accept: 'application/json' };
        if (cfg.user && cfg.password) {
            const login = await this._nativeHttp({
                url: base + '/auth/login', method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                data: { username: cfg.user, password: cfg.password }
            });
            if (login.status === 401 || login.status === 403) throw new Error('DESCO rejected the saved login');
            if (login.status >= 400) throw new Error('DESCO login failed (' + login.status + ')');
        }
        const number = String(cfg.number || '').replace(/\D/g, '');
        const accountsRes = await this._nativeHttp({ url: base + '/accounts', headers });
        if (accountsRes.status === 401 || accountsRes.status === 403) throw new Error('DESCO login required');
        const accountsBody = this._jsonPayload(accountsRes) || {};
        const accounts = Array.isArray(accountsBody) ? accountsBody : (accountsBody.accounts || []);
        const norm = v => String(v || '').replace(/\D/g, '');
        let account = accounts.find(a => norm(a.accountNo) === number) || null;
        if (!account && number.length !== 12) {
            const linkRes = await this._nativeHttp({
                url: base + '/accounts/link', method: 'POST',
                headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                data: { accountNo: number }
            });
            const linked = this._jsonPayload(linkRes);
            if (linked && linked.accountId !== undefined) account = linked;
        }
        if (!account || account.accountId === undefined || account.accountId === null) throw new Error('DESCO account not linked');
        const balRes = await this._nativeHttp({ url: base + '/accounts/' + account.accountId + '/balance', headers });
        if (balRes.status === 401 || balRes.status === 403) throw new Error('DESCO session expired');
        const bal = this._jsonPayload(balRes);
        if (!bal || bal.balance === undefined || bal.balance === null) return null;
        const out = { balance: Number(bal.balance), info: cfg.info || null };
        try {
            const summaryRes = await this._nativeHttp({ url: base + '/accounts/' + account.accountId + '/summary', headers });
            const s = this._jsonPayload(summaryRes);
            if (s && typeof s === 'object') {
                out.info = {
                    name: s.customerName || '', account: s.accountNo || account.accountNo || '',
                    meter: s.meterNo || '', route: s.route || '', load: s.sanctionLoad || '',
                    tariff: s.tariffSolution || '', phase: s.phaseType || '', status: s.status || ''
                };
            }
        } catch (e) { /* summary is optional */ }
        const acct = base + '/accounts/' + account.accountId;
        const qs = o => Object.keys(o).map(k => k + '=' + encodeURIComponent(o[k])).join('&');
        const unwrap = body => Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
        try {
            const dRes = await this._nativeHttp({ url: acct + '/usage/daily?' + qs({ dateFrom: this._elecDateStr(-29), dateTo: this._elecDateStr(0) }), headers });
            const dBody = this._jsonPayload(dRes);
            const dRows = Array.isArray(dBody) ? dBody : (dBody && Array.isArray(dBody.days) ? dBody.days : []);
            out.daily = dRows.map(r => ({
                date: String(r.consumptionDate || r.date || r.readingDate || '').slice(0, 10),
                kwh: Number(r.dailyConsumedUnit ?? r.consumedUnit ?? r.consumptionUnit ?? 0) || 0,
                taka: Number(r.dailyConsumedTaka ?? r.consumedTaka ?? r.consumptionTaka ?? 0) || 0
            })).filter(r => r.date).sort((a, b) => a.date < b.date ? -1 : 1);
        } catch (e) { /* usage is optional */ }
        try {
            const mRes = await this._nativeHttp({ url: acct + '/usage/monthly?' + qs({ monthFrom: this._elecMonthStr(-11), monthTo: this._elecMonthStr(0) }), headers });
            out.monthly = unwrap(this._jsonPayload(mRes)).map(r => ({
                month: String(r.month || r.consumptionMonth || '').slice(0, 7),
                kwh: Number(r.consumedUnit ?? r.consumptionUnit ?? 0) || 0,
                taka: Number(r.consumedTaka ?? r.consumptionTaka ?? 0) || 0
            })).filter(r => r.month).sort((a, b) => a.month < b.month ? -1 : 1);
        } catch (e) { /* usage is optional */ }
        try {
            const hRes = await this._nativeHttp({ url: acct + '/transactions?' + qs({ dateFrom: this._elecDateStr(-364), dateTo: this._elecDateStr(0) }), headers });
            out.history = unwrap(this._jsonPayload(hRes)).slice(0, 60).map(r => ({
                date: r.rechargeDate || r.date || r.createdAt || '',
                token: (Array.isArray(r.chargeItems) ? r.chargeItems.map(c => c.tokenNo || c.token || '').filter(Boolean).join(', ') : '') || r.tokenNo || r.token || r.orderID || r.orderId || '',
                total: Number(r.totalAmount) || 0,
                amount: Number(r.energyAmount) || 0,
                kwh: Number(r.energyUnit) || 0,
                rent: Number(r.meterRent) || 0,
                charge: Number(r.demandCharge) || 0,
                vat: Number(r.vat ?? r.VAT) || 0,
                rebate: Number(r.rebate) || 0,
                status: r.orderStatus || r.status || r.rechargeStatus || ''
            }));
        } catch (e) { /* history is optional */ }
        return out;
    },
    async _nescoBalance(cfg) {
        const panel = 'https://customer.nesco.gov.bd/pre/panel';
        const ua = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
        const htmlRes = await this._nativeHttp({ url: panel, headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml' } });
        const html = typeof htmlRes.data === 'string' ? htmlRes.data : '';
        const token = (html.match(/name="_token"\s+value="([^"]+)"/) || [])[1];
        if (!token) throw new Error('NESCO portal session failed');
        const submit = '\u09B0\u09BF\u099A\u09BE\u09B0\u09CD\u099C \u09B9\u09BF\u09B8\u09CD\u099F\u09CD\u09B0\u09BF';
        const form = '_token=' + encodeURIComponent(token) + '&cust_no=' + encodeURIComponent(String(cfg.number).replace(/\D/g, '')) + '&submit=' + encodeURIComponent(submit);
        const post = await this._nativeHttp({
            url: panel, method: 'POST',
            headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml', 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://customer.nesco.gov.bd', Referer: panel },
            data: form
        });
        const out = typeof post.data === 'string' ? post.data : '';
        let balance = '';
        let inputs = [];
        const start = out.indexOf('id="con_info_div"');
        if (start >= 0) {
            let end = out.indexOf('consumerRechargeData', start);
            if (end < 0) end = out.indexOf('arrear_notice_div', start);
            if (end < 0) end = out.length;
            const seg = out.slice(start, end);
            inputs = [...seg.matchAll(/<input[^>]*(?:readonly|disabled)[^>]*value="([^"]*)"/g)].map(m => m[1]);
            balance = (inputs[14] || '').trim();
        }
        if (!balance) {
            const m = out.match(/id="[^"]*balance[^"]*"[^>]*value="([^"]*)"/i);
            if (m) balance = m[1];
        }
        if (!balance) return null;
        const val = i => this._unhtml((inputs[i] || '').trim());
        const history = [];
        const reRows = /<[^>]*?consumerRechargeData[^>]*>/g;
        let row;
        while ((row = reRows.exec(out)) && history.length < 8) {
            const tag = row[0];
            const attr = k => {
                const mm = tag.match(new RegExp("data-" + k + "=[\"']([^\"']*)", 'i'));
                return mm ? this._unhtml(mm[1]) : '';
            };
            const amount = parseFloat(String(attr('totalamount')).replace(/,/g, '')) || 0;
            const date = attr('purchasedate');
            if (!date && !amount) continue;
            history.push({ date, amount, method: attr('salename'), token: attr('token'), kwh: parseFloat(String(attr('purchaseenergy')).replace(/,/g, '')) || 0 });
        }
        return {
            balance: Number(String(balance).replace(/[,\s৳]/g, '')),
            info: {
                name: val(0), address: val(2), mobile: val(3), office: val(4),
                account: val(6), meter: val(7), load: val(8), tariff: val(9),
                meterType: val(10), status: val(11), installDate: val(12), minRecharge: val(13)
            },
            history
        };
    },
    // Floating "Add" pills (Meal / Expense / Deposit / Bazar / Notice) share one
    // draggable position: drag any of them and every page keeps it there.
    _addPillSel: '.aam-footer .aam-save-btn, .abazar-fab, .anotice-fab',
    _addPillStoreKey: 'mess_add_pill_pos',
    _addPillSaved() {
        try {
            const p = JSON.parse(localStorage.getItem(this._addPillStoreKey) || 'null');
            if (p && typeof p.right === 'number' && typeof p.bottom === 'number') return p;
        } catch (e) {}
        return null;
    },
    // While the offline banner is shown it owns the bottom strip, so every
    // floating Add pill is lifted above it instead of sitting underneath.
    _addPillLift() {
        const offline = this._connOffline != null ? this._connOffline : this._offline();
        if (!offline) return 0;
        const el = document.getElementById('connectivity-banner');
        const h = el ? Math.round(el.getBoundingClientRect().height || el.offsetHeight || 0) : 0;
        return Math.max(h + 6, 50);
    },
    _applyAddPillPos(p) {
        if (!p) return;
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const vh = document.documentElement.clientHeight || window.innerHeight;
        const lift = this._addPillLift();
        document.querySelectorAll(this._addPillSel).forEach(btn => {
            const w = btn.offsetWidth || 118, h = btn.offsetHeight || 54;
            const right = Math.min(Math.max(8, p.right), Math.max(8, vw - w - 8));
            const bottom = Math.min(Math.max(8, Math.max(8, p.bottom) + lift), Math.max(8, vh - h - 8));
            btn.style.position = 'fixed';
            btn.style.left = 'auto';
            btn.style.top = 'auto';
            btn.style.right = right + 'px';
            btn.style.bottom = bottom + 'px';
            btn.style.margin = '0';
        });
    },
    _initAddPillDrag() {
        const saved = this._addPillSaved();
        if (saved) this._applyAddPillPos(saved);
        window.addEventListener('resize', () => {
            const p = this._addPillSaved();
            if (p) this._applyAddPillPos(p);
        });
        document.querySelectorAll(this._addPillSel).forEach(btn => {
            if (btn.dataset.addPillDrag) return;
            btn.dataset.addPillDrag = '1';
            let startX = 0, startY = 0, baseLeft = 0, baseTop = 0, active = false, moved = false;
            btn.addEventListener('pointerdown', e => {
                if (e.button) return;
                const r = btn.getBoundingClientRect();
                startX = e.clientX; startY = e.clientY;
                baseLeft = r.left; baseTop = r.top;
                active = true; moved = false;
                try { btn.setPointerCapture(e.pointerId); } catch (err) {}
            });
            btn.addEventListener('pointermove', e => {
                if (!active) return;
                const dx = e.clientX - startX, dy = e.clientY - startY;
                if (!moved) {
                    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
                    moved = true;
                    btn.classList.add('add-pill-dragging');
                }
                const vw = document.documentElement.clientWidth || window.innerWidth;
                const vh = document.documentElement.clientHeight || window.innerHeight;
                const w = btn.offsetWidth, h = btn.offsetHeight;
                btn.style.position = 'fixed';
                btn.style.right = 'auto'; btn.style.bottom = 'auto'; btn.style.margin = '0';
                btn.style.left = Math.min(Math.max(8, baseLeft + dx), Math.max(8, vw - w - 8)) + 'px';
                btn.style.top = Math.min(Math.max(8, baseTop + dy), Math.max(8, vh - h - 8)) + 'px';
                e.preventDefault();
            });
            const finish = e => {
                if (!active) return;
                active = false;
                try { btn.releasePointerCapture(e.pointerId); } catch (err) {}
                btn.classList.remove('add-pill-dragging');
                if (!moved) return;
                const r = btn.getBoundingClientRect();
                const vw = document.documentElement.clientWidth || window.innerWidth;
                const vh = document.documentElement.clientHeight || window.innerHeight;
                // Store the pill's own spot, without the offline lift, so it
                // drops back to where the user put it once the link is back.
                const pos = { right: Math.max(8, Math.round(vw - r.right)), bottom: Math.max(8, Math.round(vh - r.bottom) - this._addPillLift()) };
                try { localStorage.setItem(this._addPillStoreKey, JSON.stringify(pos)); } catch (err) {}
                this._applyAddPillPos(pos);
                // A drag must not fire the button's own action.
                const swallow = ev => {
                    if (ev.target === btn || btn.contains(ev.target)) { ev.preventDefault(); ev.stopPropagation(); }
                };
                document.addEventListener('click', swallow, true);
                setTimeout(() => document.removeEventListener('click', swallow, true), 400);
            };
            btn.addEventListener('pointerup', finish);
            btn.addEventListener('pointercancel', finish);
        });
    },

    _driveFiles: {
        about: { url: 'https://www.googleapis.com/drive/v3/files/1s45exjbMZhDk-Yt7oHSYjO6P_FiPs3YY?alt=media&key=AIzaSyAX7T6Vd75LnhQg15IydOLEYqjfGUT8TO8', key: 'cache_about_md' },
        contact: { url: 'https://www.googleapis.com/drive/v3/files/1VNmXxG33NWMphp1mz2xQGWcm9NdCc3oH?alt=media&key=AIzaSyAX7T6Vd75LnhQg15IydOLEYqjfGUT8TO8', key: 'cache_contact_md' }
    },
    async _cacheDriveFiles() {
        if (this._cacheDriveBusy) return;
        this._cacheDriveBusy = true;
        try {
            for (const [name, cfg] of Object.entries(this._driveFiles)) {
                const existing = localStorage.getItem(cfg.key);
                if (existing && existing.trimStart().startsWith('{')) localStorage.removeItem(cfg.key);
                try {
                    const resp = await fetch(cfg.url);
                    const text = await resp.text();
                    if (text && text.length > 10 && !text.includes('<!DOCTYPE') && !text.trimStart().startsWith('{')) {
                        localStorage.setItem(cfg.key, text);
                    } else if (!localStorage.getItem(cfg.key)) {
                        localStorage.setItem(cfg.key, `# ${name === 'about' ? 'About App' : 'Contact Developer'}\n\nContent loading...`);
                    }
                } catch (e) {
                    if (!localStorage.getItem(cfg.key)) {
                        localStorage.setItem(cfg.key, `# ${name === 'about' ? 'About App' : 'Contact Developer'}\n\nContent loading...`);
                    }
                }
            }
        } finally { this._cacheDriveBusy = false; }
    },
    _mdToHtml(md) {
        let html = '';
        for (const line of md.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) { html += '<div style="height:4px"></div>'; continue; }
            const inline = s => s
                .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
                .replace(/\*(.+?)\*/g, '<em>$1</em>')
                .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2" target="_blank" rel="noopener" style="color:var(--primary)">$1</a>')
                .replace(/`(.+?)`/g, '<code style="background:var(--bg);padding:1px 4px;border-radius:3px">$1</code>');
            if (trimmed.startsWith('## ') || trimmed.startsWith('# ')) {
                html += `<div style="font-weight:700;font-size:13px;color:var(--primary);margin:6px 0 2px">${trimmed.replace(/^#+\s*/, '')}</div>`;
            } else if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                html += `<div style="font-size:12px;line-height:1.5;margin-left:8px">• ${inline(trimmed.slice(2))}</div>`;
            } else if (trimmed === '---') {
                html += '<hr style="border:none;border-top:1px solid var(--border);margin:8px 0">';
            } else {
                html += `<div style="font-size:12px;line-height:1.5">${inline(trimmed)}</div>`;
            }
        }
        return html;
    },
    _isValidMd(md) {
        if (!md || md.length < 10) return false;
        const t = md.trimStart();
        if (t.startsWith('{') || /^<!doctype/i.test(t) || /^<html/i.test(t)) return false;
        if (md.includes('Content loading')) return false;
        return true;
    },
    _showContentRetry(fn, lang) {
        const body = document.getElementById('dlgBody');
        if (!body || document.getElementById('dlg').hidden) return;
        const msg = lang === 'bn' ? 'কনটেন্ট লোড করা যায়নি। ইন্টারনেট সংযোগ চেক করুন।' : "Couldn't load content. Check your connection.";
        const btn = lang === 'bn' ? 'আবার চেষ্টা করুন' : 'Retry';
        body.innerHTML = `<div style="text-align:center;padding:18px 0"><p style="margin:0 0 14px;font-size:14px;color:var(--text);opacity:.7">${msg}</p><button type="button" onclick="App.${fn}()" style="padding:10px 26px;border:none;border-radius:10px;background:var(--primary);color:#fff;font-size:14px;font-weight:600;font-family:inherit;cursor:pointer">${btn}</button></div>`;
    },
    aboutApp() {
        const lang = this._currentLang || 'en';
        const loadingHtml = `<div style="text-align:center;padding:20px 0"><div class="spinner" style="margin:0 auto;width:26px;height:26px;border:3px solid var(--border);border-top-color:var(--primary);border-radius:50%;animation:spin .8s linear infinite"></div><p style="margin:12px 0 0;font-size:14px;color:var(--text);opacity:.6">${lang === 'bn' ? 'লোড হচ্ছে...' : 'Loading...'}</p></div>`;
        this.openDialog('', loadingHtml, []);
        const cached = localStorage.getItem('cache_about_md');
        const hasCached = this._isValidMd(cached);
        if (hasCached) this._renderAboutFromMd(cached);
        fetch(this._driveFiles.about.url)
            .then(r => r.text())
            .then(md => {
                if (!this._isValidMd(md)) { if (!hasCached) this._showContentRetry('aboutApp', lang); return; }
                localStorage.setItem('cache_about_md', md);
                if (md !== cached && !document.getElementById('dlg').hidden) this._renderAboutFromMd(md);
            })
            .catch(() => { if (!hasCached) this._showContentRetry('aboutApp', lang); });
    },
    _renderAboutFromMd(md) {
        const lang = this._currentLang || 'en';
        const versionEl = document.querySelector('[data-lang-key="prof_version"]');
        const versionText = versionEl ? versionEl.textContent : 'Version';
        const versionHtml = `<p style="margin-top:16px;font-size:12px;color:var(--text);opacity:.4;text-align:center">${versionText}</p>`;
        const html = `
            <div style="text-align:center;margin-bottom:8px">
                <img src="app-icon.png" alt="" style="width:64px;height:64px;border-radius:16px;box-shadow:0 4px 16px rgba(0,0,0,0.15);margin-bottom:8px">
                <div style="font-weight:700;font-size:15px;margin-top:2px">Mess Manager</div>
                <div style="font-size:13px;color:var(--text-secondary);margin-top:2px">${lang === 'bn' ? 'আপনার মেস সহজে পরিচালনা করুন' : 'Manage your mess easily'}</div>
            </div>
            ${this._mdToHtml(md)}
            ${versionHtml}`;
        const dialogBody = document.getElementById('dlgBody');
        if (dialogBody) { dialogBody.innerHTML = html; }
    },
    contactDeveloper() {
        const lang = this._currentLang || 'en';
        const loadingHtml = `<div style="text-align:center;padding:20px 0"><div class="spinner" style="margin:0 auto;width:26px;height:26px;border:3px solid var(--border);border-top-color:var(--primary);border-radius:50%;animation:spin .8s linear infinite"></div><p style="margin:12px 0 0;font-size:14px;color:var(--text);opacity:.6">${lang === 'bn' ? 'লোড হচ্ছে...' : 'Loading...'}</p></div>`;
        this.openDialog('', loadingHtml, []);
        const cached = localStorage.getItem('cache_contact_md');
        const hasCached = this._isValidMd(cached);
        if (hasCached) this._renderContactFromMd(cached);
        fetch(this._driveFiles.contact.url)
            .then(r => r.text())
            .then(md => {
                if (!this._isValidMd(md)) { if (!hasCached) this._showContentRetry('contactDeveloper', lang); return; }
                localStorage.setItem('cache_contact_md', md);
                if (md !== cached && !document.getElementById('dlg').hidden) this._renderContactFromMd(md);
            })
            .catch(() => { if (!hasCached) this._showContentRetry('contactDeveloper', lang); });
    },
    _renderContactFromMd(md) {
        let developerName = 'Developer', bio = '';
        const entries = [];
        for (const line of md.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('##')) continue;
            const cleaned = trimmed.replace(/^[-*]\s*/, '');
            if (!cleaned.includes(':')) { if (developerName && bio !== false) bio += (bio ? '\n' : '') + cleaned; continue; }
            const idx = cleaned.indexOf(':');
            const label = cleaned.slice(0, idx).trim();
            const value = cleaned.slice(idx + 1).trim();
            if (!label || !value) continue;
            if (label.toLowerCase() === 'name') { developerName = value; continue; }
            if (['bio','description','about'].includes(label.toLowerCase())) { bio = value; continue; }
            entries.push({ label, value });
        }
        const icons = {
            whatsapp: '<svg width="20" height="20" viewBox="0 0 24 24" fill="#25D366"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>',
            messenger: '<svg width="20" height="20" viewBox="0 0 24 24" fill="#00B2FF"><path d="M12 2C6.477 2 2 6.145 2 11.243c0 2.907 1.438 5.502 3.681 7.18V22l3.436-1.885c.915.252 1.887.385 2.883.385 5.523 0 10-4.145 10-9.257C22 6.145 17.523 2 12 2zm1.062 12.517l-2.55-2.735-4.979 2.735 5.494-5.832 2.614 2.735 4.916-2.735-5.495 5.832z"/></svg>',
            email: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>',
            github: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2A10 10 0 002 12c0 4.42 2.87 8.17 6.84 9.5.5.08.66-.23.66-.5v-1.69c-2.77.6-3.36-1.34-3.36-1.34-.46-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.87 1.52 2.34 1.07 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.92 0-1.11.38-2 1.03-2.71-.1-.25-.45-1.29.1-2.64 0 0 .84-.27 2.75 1.02.79-.22 1.65-.33 2.5-.33.85 0 1.71.11 2.5.33 1.91-1.29 2.75-1.02 2.75-1.02.55 1.35.2 2.39.1 2.64.65.71 1.03 1.6 1.03 2.71 0 3.82-2.34 4.66-4.57 4.91.36.31.69.92.69 1.85V21c0 .27.16.59.67.5C19.14 20.16 22 16.42 22 12A10 10 0 0012 2z"/></svg>',
            facebook: '<svg width="20" height="20" viewBox="0 0 24 24" fill="#1877F2"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>',
            instagram: '<svg width="20" height="20" viewBox="0 0 24 24" fill="url(#ig2)"><defs><linearGradient id="ig2" x1="0" y1="24" x2="24" y2="0"><stop offset="0%" stop-color="#feda75"/><stop offset="25%" stop-color="#fa7e1e"/><stop offset="50%" stop-color="#d62976"/><stop offset="75%" stop-color="#962fbf"/><stop offset="100%" stop-color="#4f5bd5"/></linearGradient></defs><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zM12 0C8.741 0 8.333.014 7.053.072 2.695.272.273 2.69.073 7.052.014 8.333 0 8.741 0 12c0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98C8.333 23.986 8.741 24 12 24c3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98C15.668.014 15.259 0 12 0zm0 5.838a6.162 6.162 0 100 12.324 6.162 6.162 0 000-12.324zM12 16a4 4 0 110-8 4 4 0 010 8zm6.406-11.845a1.44 1.44 0 100 2.881 1.44 1.44 0 000-2.881z"/></svg>',
            telegram: '<svg width="20" height="20" viewBox="0 0 24 24" fill="#0088cc"><path d="M11.944 0A12 12 0 000 12a12 12 0 0012 12 12 12 0 0012-12A12 12 0 0012 0a12 12 0 00-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 01.171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.479.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>',
            mobile: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z"/></svg>',
            phone: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/></svg>',
            website: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/></svg>'
        };
        let html = `<div style="text-align:center;margin-bottom:16px"><div style="font-weight:700;font-size:22px;margin-bottom:12px;color:var(--text)">${this.esc(developerName)}</div>`;
        if (bio) html += `<div style="font-size:14px;line-height:1.7;color:var(--text-secondary);margin-bottom:16px;text-align:center">${this.esc(bio)}</div>`;
        html += '</div><div style="display:flex;flex-direction:column;gap:10px">';
        for (const { label, value } of entries) {
            const lower = label.toLowerCase();
            let href = value;
            if (lower.includes('whatsapp')) { href = value.startsWith('http') ? value : 'https://wa.me/' + value.replace(/[^a-zA-Z0-9_]/g, ''); }
            else if (lower.includes('messenger')) href = value.startsWith('http') ? value : 'https://m.me/' + value.replace(/^https?:\/\/(www\.)?(m\.me|facebook\.com\/messages)\//, '');
            else if (lower.includes('email') || lower.includes('mail')) href = 'mailto:' + value;
            else if (lower.includes('github')) href = 'https://github.com/' + value.replace(/^https?:\/\/github\.com\//, '');
            else if (lower.includes('instagram')) href = 'https://instagram.com/' + value.replace(/^https?:\/\/(www\.)?instagram\.com\//, '');
            else if (lower.includes('facebook')) href = 'https://facebook.com/' + value.replace(/^https?:\/\/(www\.)?facebook\.com\//, '');
            else if (lower.includes('telegram')) href = 'https://t.me/' + value.replace(/^https?:\/\/t\.me\//, '');
            else if (lower.includes('twitter') || lower === 'x') href = 'https://x.com/' + value.replace(/^https?:\/\/(www\.)?(twitter|x)\.com\//, '');
            else if (lower.includes('phone') || lower.includes('mobile')) href = 'tel:' + value.replace(/[^0-9+]/g, '');
            else if (lower.includes('website') || lower.includes('url')) href = value.startsWith('http') ? value : 'https://' + value;
            const isPhone = lower.includes('phone') || lower.includes('mobile');
            const iconKey = lower.includes('messenger') ? 'messenger' : isPhone ? 'mobile' : lower.includes('instagram') ? 'instagram' : Object.keys(icons).find(k => lower.includes(k));
            html += `<a href="${this.esc(href)}" ${isPhone ? '' : 'target="_blank" rel="noopener"'} class="settings-box" style="text-decoration:none;display:flex;align-items:center;justify-content:center;gap:10px"><span style="display:flex;align-items:center">${iconKey ? icons[iconKey] : '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/></svg>'}</span><span style="text-align:center">${this.esc(label)}</span></a>`;
        }
        html += '</div>';
        document.getElementById('dlgBody').innerHTML = html;
    },
    _renderContactFallback() {
        document.getElementById('dlgBody').innerHTML = `<div style="text-align:center;padding:8px 0 20px"><div style="width:72px;height:72px;border-radius:50%;background:var(--primary);color:#fff;display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:700;margin:0 auto 12px;font-family:'Inter',sans-serif">M</div><h3 style="margin:0;font-size:20px;font-weight:800;color:var(--text)">Mahmudul Hasan</h3><p style="margin:6px 0 0;font-size:13px;color:var(--text);opacity:.5;line-height:1.5">I'm an Android developer who enjoys turning ideas into fast, reliable, and user-friendly apps.</p></div><div style="display:flex;flex-direction:column;gap:10px;padding:0 4px"><a href="https://wa.me/mhasanbogura" target="_blank" style="display:flex;align-items:center;gap:12px;padding:14px 16px;border:1.5px solid var(--card-border);border-radius:14px;text-decoration:none;color:var(--text);font-weight:600;font-size:15px"><svg width="24" height="24" viewBox="0 0 24 24" fill="#25D366"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>WhatsApp</a><a href="https://m.me/mhasanbogura" target="_blank" style="display:flex;align-items:center;gap:12px;padding:14px 16px;border:1.5px solid var(--card-border);border-radius:14px;text-decoration:none;color:var(--text);font-weight:600;font-size:15px"><svg width="24" height="24" viewBox="0 0 24 24" fill="#0084FF"><path d="M12 2C6.36 2 2 6.13 2 11.7c0 2.91 1.2 5.42 3.15 7.2V22l3.04-1.67c.85.24 1.76.37 2.81.37 5.64 0 10-4.13 10-9.7S17.64 2 12 2zm1 12.5l-2.5-2.7L5.5 14.5l5.5-5.8 2.5 2.7 4.5-2.7-5.5 5.8z"/></svg>Messenger</a></div>`;
    },

    // ==================== BAZAR NOTE PAGE ====================
    async loadBazarNote() {
        if (!this.messId) return;
        try {
            const items = this._applyPending(`messes/${this.messId}/bazarNote`, await this._dbGet(`messes/${this.messId}/bazarNote`, 'bazarNote'));
            const keys = Object.keys(items);
            document.getElementById('abn-count').textContent = keys.length;
            const div = document.getElementById('abn-items');
            if (!keys.length) { div.innerHTML = '<p class="abn-empty">Nothing on the list. Add whatever the house has run out of — anyone can.</p>'; return; }
            div.innerHTML = keys.map(k => {
                const item = items[k];
                return `<div class="abn-item"><span class="abn-item-text">${this.esc(item.name || item)}</span><button class="abn-item-del" onclick="App.removeBazarNote('${k}')"><span class="material-icons-round">close</span></button></div>`;
            }).join('');
        } catch (e) { console.error('loadBazarNote error:', e); }
    },

    async addBazarNote() {
        const inp = document.getElementById('abn-input');
        const name = inp.value.trim();
        if (!name) return;
        const offline = this._offline();
        this._saveWrite(`messes/${this.messId}/bazarNote`, { name, addedBy: this.currentUser?.displayName || 'User', createdAt: Date.now() }, 'push');
        inp.value = '';
        this._cacheClearAll();
        this.loadBazarNote();
        if (offline) this.toast('Saved offline. Syncs when online', 'info');
    },

    async removeBazarNote(key) {
        try {
            await this._saveWrite(`messes/${this.messId}/bazarNote/${key}`, null, 'remove');
            this._cacheClearAll();
            this.loadBazarNote();
        } catch (e) { this.toast(this.errText(e), 'error'); }
    },
    // ==================== ANALYSIS PAGE ====================
    async loadMonthly() {
        if (!this.messId) return;
        const sm = this.getSelMonth();
        const year = sm.year;
        const mon = sm.month;
        const month = sm.key;
        const daysInMonth = new Date(year, mon + 1, 0).getDate();
        const monthEnd = month + '-' + String(daysInMonth).padStart(2, '0');
        const monthLabel = `${new Date(year, mon).toLocaleString('en-US', { month: 'long' })} ${year}`;
        try {
            const prevMonthDate = new Date(year, mon - 1, 1);
            const prevMonth = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;
            const prevDays = new Date(year, mon, 0).getDate();
            const prevEnd = prevMonth + '-' + String(prevDays).padStart(2, '0');
            // One parallel batch instead of six sequential round trips. Members,
            // bazar and deposits come from the offline cache when it is warm, so
            // repeat visits paint immediately (a background refresh corrects them).
            const [membersRaw, allBzRaw, depAllRaw, mlSnap] = await Promise.all([
                this._dbGet(`messes/${this.messId}/members`, 'members'),
                this._dbGet(`messes/${this.messId}/bazarItems`, 'bazarItems'),
                this._dbGet(`messes/${this.messId}/deposits`, 'deposits'),
                this._dbGet(`messes/${this.messId}/meals`, 'meals_month')
            ]);
            // _dbGet returns plain objects, so overlay the queued writes and read
            // the result (the pending map mutates in place).
            const mlData = this._applyPending(`messes/${this.messId}/meals`, mlSnap || {});
            const allBz = this._applyPending(`messes/${this.messId}/bazarItems`, allBzRaw || {});
            const depAll = this._applyPending(`messes/${this.messId}/deposits`, depAllRaw || {});
            const members = membersRaw || {};
            const mids = Object.keys(members).filter(id => id.startsWith('member_')).sort((a, b) => (members[a]?.name || '').localeCompare(members[b]?.name || ''));
            const allMids = Object.keys(members);
            const currentNames = new Set(allMids.map(id => (members[id] || {}).name).filter(Boolean));
            const orphanNames = new Set();
            const uidToName = {};
            allMids.forEach(id => { const n = (members[id] || {}).name; if (n) uidToName[id] = n; });
            const resolveName = (id) => uidToName[id] || id;

            let totalBazar = 0, totalMealBazar = 0, totalUtilBazar = 0;
            const bzByName = {};
            const bzByDay = {};
            const mealBzByDay = {};
            const utilBzByDay = {};
            const itemFreq = {};
            const mealItemFreq = {};
            const utilItemFreq = {};
            const mealPaidBy = {};
            const utilPaidBy = {};
            const utilByName = {};
            const rentByName = {};
            Object.values(allBz).forEach(b => {
                const amt = parseFloat(b.cost) || 0;
                if (b.date && b.date.startsWith(month)) {
                    totalBazar += amt;
                    const isUtil = (b.category || 'bazar') === 'utility';
                    if (isUtil) totalUtilBazar += amt;
                    else totalMealBazar += amt;
                    const n = (b.memberId || '').trim();
                    if (n) bzByName[n] = (bzByName[n] || 0) + amt;
                    if (!isUtil) {
                        const rn = resolveName(n);
                        if (rn && rn !== 'Manager') { mealPaidBy[rn] = (mealPaidBy[rn] || 0) + amt; if (!currentNames.has(rn)) orphanNames.add(rn); }
                    } else {
                        const rn = resolveName(n);
                        if (rn && rn !== 'Manager') { utilPaidBy[rn] = (utilPaidBy[rn] || 0) + amt; if (!currentNames.has(rn)) orphanNames.add(rn); }
                        const sw = resolveName((b.splitWith || b.memberId || '').trim());
                        if (sw) {
                            if (sw !== 'Manager' && !currentNames.has(sw)) orphanNames.add(sw);
                            if ((b.name || '').toLowerCase() === 'rent') rentByName[sw] = (rentByName[sw] || 0) + amt;
                            else utilByName[sw] = (utilByName[sw] || 0) + amt;
                        }
                    }
                    const day = parseInt(b.date.slice(8, 10), 10);
                    if (day) {
                        bzByDay[day] = (bzByDay[day] || 0) + amt;
                        if (isUtil) utilBzByDay[day] = (utilBzByDay[day] || 0) + amt;
                        else mealBzByDay[day] = (mealBzByDay[day] || 0) + amt;
                    }
                    if (b.name) {
                        const iname = b.name.trim().toLowerCase();
                        const targetFreq = isUtil ? utilItemFreq : mealItemFreq;
                        if (!itemFreq[iname]) itemFreq[iname] = { name: b.name.trim(), count: 0, total: 0 };
                        itemFreq[iname].count++;
                        itemFreq[iname].total += amt;
                        if (!targetFreq[iname]) targetFreq[iname] = { name: b.name.trim(), count: 0, total: 0 };
                        targetFreq[iname].count++;
                        targetFreq[iname].total += amt;
                    }
                }
            });

            const memberMeals = {};
            let totalMeals = 0;
            const mealsByDay = {};
            Object.entries(mlData).forEach(([dayKey, dayVal]) => {
                if (!dayKey.startsWith(month + '-')) return;
                const day = parseInt(dayKey.slice(8, 10), 10);
                Object.entries(dayVal || {}).forEach(([name, m]) => {
                    if (!currentNames.has(name)) { if (name !== 'Manager') orphanNames.add(name); }
                    const base = (m.breakfast || 0) + (m.lunch || 0) + (m.dinner || 0);
                    memberMeals[name] = (memberMeals[name] || 0) + base;
                    totalMeals += base;
                    if (day) mealsByDay[day] = (mealsByDay[day] || 0) + base;
                });
            });

            const rate = totalMeals > 0 ? totalMealBazar / totalMeals : 0;

            const depByName = {};
            let totalDep = 0, totalMealDep = 0, totalUtilDep = 0;
            Object.values(depAll).forEach(v => {
                if (v && typeof v.amount === 'number' && v.memberId && v.date && v.date.startsWith(month)) {
                    totalDep += v.amount;
                    const resolvedId = resolveName(v.memberId);
                    if (resolvedId && resolvedId !== 'Manager' && !currentNames.has(resolvedId)) orphanNames.add(resolvedId);
                    const cat = v.category || 'meal';
                    if (cat === 'utility') {
                        totalUtilDep += v.amount;
                    } else {
                        depByName[resolvedId] = (depByName[resolvedId] || 0) + v.amount;
                        totalMealDep += v.amount;
                    }
                }
            });
            Object.entries(mealPaidBy).forEach(([name, amt]) => {
                depByName[name] = (depByName[name] || 0) + amt;
                totalMealDep += amt;
            });
            Object.entries(utilPaidBy).forEach(([name, amt]) => {
                totalUtilDep += amt;
            });

            let totalUtility = 0, totalRent = 0;
            Object.values(allBz).forEach(b => {
                if (b.date && b.date.startsWith(month) && (b.category || 'bazar') === 'utility') {
                    const amt = parseFloat(b.cost) || 0;
                    if (['rent', 'বাসা ভাড়া'].includes((b.name || '').normalize('NFC').toLowerCase())) totalRent += amt;
                    else totalUtility += amt;
                }
            });

            const utilRate = mids.length > 0 ? (totalUtility + totalRent) / mids.length : 0;

            const mealPaidIn = totalMealDep + totalMealBazar;
            const mealCharged = totalMeals * rate;
            const utilPaidIn = totalUtilDep;
            const utilCharged = totalUtility + totalRent;

            const topMealItems = Object.values(mealItemFreq).sort((a, b) => b.total - a.total);
            const topUtilItems = Object.values(utilItemFreq).sort((a, b) => b.total - a.total);

            const balNames = mids.map(mid => members[mid]?.name || 'Unknown');
            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                if ((memberMeals[n] || 0) > 0 || (depByName[n] || 0) > 0) balNames.push(n);
            });
            const memberBalances = balNames.map(name => {
                const dep = depByName[name] || 0;
                const mealCost = (memberMeals[name] || 0) * rate;
                return { name, balance: dep - mealCost };
            }).sort((a, b) => a.name.localeCompare(b.name));

            let prevBzTotal = 0;
            Object.values(allBz).forEach(b => {
                if (b.date && b.date >= prevMonth + '-01' && b.date <= prevEnd) prevBzTotal += parseFloat(b.cost) || 0;
            });
            let prevMeals = 0;
            Object.entries(mlData).forEach(([dayKey, dayVal]) => {
                if (dayKey < prevMonth + '-01' || dayKey > prevEnd) return;
                Object.values(dayVal || {}).forEach(m => { prevMeals += (m.breakfast || 0) + (m.lunch || 0) + (m.dinner || 0); });
            });
            const prevRate = prevMeals > 0 ? prevBzTotal / prevMeals : 0;
            const rateDiff = prevRate > 0 ? ((rate - prevRate) / prevRate * 100).toFixed(0) : 0;

            let prevUtilBz = 0;
            Object.values(allBz).forEach(b => {
                if (b.date && b.date >= prevMonth + '-01' && b.date <= prevEnd && (b.category || 'bazar') === 'utility') prevUtilBz += parseFloat(b.cost) || 0;
            });
            const prevUtilRate = mids.length > 0 ? prevUtilBz / mids.length : 0;
            const utilRateDiff = prevUtilRate > 0 ? ((utilRate - prevUtilRate) / prevUtilRate * 100).toFixed(0) : 0;

            const shareNames = mids.map(mid => members[mid]?.name || 'Unknown');
            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                if ((memberMeals[n] || 0) > 0) shareNames.push(n);
            });
            const mealShare = shareNames.map(name => {
                return { name, meals: memberMeals[name] || 0 };
            }).filter(m => m.meals > 0).sort((a, b) => b.meals - a.meals);

            const utilShareNames = mids.map(mid => members[mid]?.name || 'Unknown');
            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                if (((rentByName[n] || 0) + (utilByName[n] || 0)) > 0) utilShareNames.push(n);
            });
            const utilCostShare = [...new Set(utilShareNames)].map(name => ({
                name, meals: (rentByName[name] || 0) + (utilByName[name] || 0)
            })).filter(m => m.meals > 0).sort((a, b) => b.meals - a.meals);

            const page = document.getElementById('page-monthly');
            page.innerHTML = `
                <div class="am-head">
                    <h2>Analysis</h2>
                </div>
                <div class="am-body">
                    <div class="am-month-row" onclick="App.toggleMonthMenu(this)" style="cursor:pointer"><span data-lang-key="an_current_month">Month:</span><span class="month-pick"><strong id="am-month-label">-</strong><span class="material-icons-round">expand_more</span></span></div>
                    <div class="am-tabs">
                        <button class="am-tab active" onclick="App.switchAnalysisTab('meal')"><span class="material-icons-round" style="font-size:16px;vertical-align:middle">restaurant</span> Meal</button>
                        <button class="am-tab" onclick="App.switchAnalysisTab('utility')"><span class="material-icons-round" style="font-size:16px;vertical-align:middle">lightbulb</span> Utility</button>
                    </div>
                    <div class="am-tab-content active" id="am-tab-meal">
                        <div class="am-stats-row">
                            <div class="am-stat-card"><small>Total meals</small><strong>${totalMeals}</strong></div>
                            <div class="am-stat-card"><small>Meal cost</small><strong>৳ ${this.fmtNum(totalMealBazar)}</strong></div>
                            <div class="am-stat-card"><small>Meal Rate</small><strong>৳ ${rate.toFixed(2)}</strong><small>Bazar ৳${this.fmtNum(totalMealBazar)}</small><small>÷ Meals ${totalMeals}</small></div>
                        </div>
                        ${mealShare.length ? `<div class="am-card">
                            <h3>Meal share by member</h3>
                            <p class="am-sub">Who ate how much of the ${totalMeals} meals</p>
                            <div class="am-donut-wrap">
                                <canvas id="am-donut" width="160" height="160"></canvas>
                                <div class="am-donut-legend">${mealShare.map((m, i) => {
                                const colors = ['#1565C0','#0d4fb5','#FFB300','#2E7D32'];
                                return `<div class="am-donut-item"><span class="am-donut-swatch" style="background:${colors[i % colors.length]}"></span><span class="am-donut-name">${this.esc(m.name)}</span><span class="am-donut-val">${m.meals}</span></div>`;
                            }).join('')}</div>
                            </div>
                        </div>` : ''}
                        ${memberBalances.length ? `<div class="am-card">
                            <h3>Member balances</h3>
                            <p class="am-sub">Green = in credit · Red = owes (deposit – meal cost)</p>
                            <div class="am-bal-list">${memberBalances.map(m => {
                                const maxAbs = Math.max(...memberBalances.map(x => Math.abs(x.balance)), 1);
                                const pct = Math.abs(m.balance) / maxAbs * 50;
                                const cls = m.balance >= 0 ? 'am-bal-pos' : 'am-bal-neg';
                                return `<div class="am-bal-row"><span class="am-bal-name">${this.esc(m.name)}</span><div class="am-bal-bar"><div class="am-bal-fill ${cls}" style="width:${pct}%"></div></div><span class="am-bal-val ${cls}">৳${this.fmtNum(m.balance)}</span></div>`;
                            }).join('')}</div>
                        </div>` : ''}
                        <div class="am-card">
                            <h3>Meal Rate trend</h3>
                            <p class="am-sub">${rateDiff >= 0 ? '▲' : '▼'} ${Math.abs(rateDiff)}% vs last month · ${rateDiff >= 0 ? 'costlier' : 'cheaper'}</p>
                            <div class="am-chart-scroll"><canvas id="am-rate-chart"></canvas></div>
                        </div>
                        <div class="am-card">
                            <h3>Bazar by day</h3>
                            <p class="am-sub">৳ ${this.fmtNum(totalMealBazar)} spent across the month</p>
                            <div class="am-chart-scroll"><canvas id="am-bz-chart"></canvas></div>
                        </div>
                        <div class="am-card">
                            <h3>Meals by day</h3>
                            <p class="am-sub">${totalMeals} meals across the month</p>
                            <div class="am-chart-scroll"><canvas id="am-ml-chart"></canvas></div>
                        </div>
                        ${topMealItems.length ? `<div class="am-card">
                            <h3>Bazar Cost Breakdown</h3>
                            <p class="am-sub">${topMealItems.length} items</p>
                            <div class="am-top-items">${topMealItems.map((it, i) => {
                                const pct = it.total / topMealItems[0].total * 100;
                                const barColors = ['#1565C0','#0d4fb5','#FFB300','#2E7D32','#F57C00','#E65100','#C62828','#AD1457','#6A1B9A','#00838F'];
                                return `<div class="am-item-row"><span class="am-item-name">${this.esc(it.name)} ${it.count > 1 ? '×' + it.count : ''}</span><div class="am-item-bar"><div class="am-item-fill" style="width:${pct}%;background:${barColors[i % barColors.length]}"></div></div><span class="am-item-cost">৳${this.fmtNum(it.total)}</span></div>`;
                            }).join('')}</div>
                        </div>` : ''}
                    </div>
                    <div class="am-tab-content" id="am-tab-utility">
                        <div class="am-stats-row">
                            <div class="am-stat-card"><small>Total deposit</small><strong>৳ ${this.fmtNum(totalUtilDep)}</strong></div>
                            <div class="am-stat-card"><small>Utility cost</small><strong>৳ ${this.fmtNum(totalUtility + totalRent)}</strong><small class="am-stat-note">Rent ৳ ${this.fmtNum(totalRent)} + Others ৳ ${this.fmtNum(totalUtility)}</small></div>
                            <div class="am-stat-card"><small>Balance</small><strong class="${totalUtilDep - totalUtility - totalRent >= 0 ? 'am-pos' : 'am-neg'}">৳ ${this.fmtNum(totalUtilDep - totalUtility - totalRent)}</strong><small class="am-stat-note">Total deposit ৳ ${this.fmtNum(totalUtilDep)} − Utility cost ৳ ${this.fmtNum(totalUtility + totalRent)}</small></div>
                        </div>
                        ${utilCostShare.length ? `<div class="am-card">
                            <h3>Cost share by member</h3>
                            <p class="am-sub">Who paid how much of the ৳ ${this.fmtNum(totalUtility + totalRent)} utility cost</p>
                            <div class="am-donut-wrap">
                                <canvas id="am-util-donut" width="160" height="160"></canvas>
                                <div class="am-donut-legend">${utilCostShare.map((m, i) => {
                                const colors = ['#F57C00','#FFB300','#E65100','#2E7D32'];
                                return `<div class="am-donut-item"><span class="am-donut-swatch" style="background:${colors[i % colors.length]}"></span><span class="am-donut-name">${this.esc(m.name)}</span><span class="am-donut-val">৳${this.fmtNum(m.meals)}</span></div>`;
                            }).join('')}</div>
                            </div>
                        </div>` : ''}
                        ${(() => {
                            const utilNames = mids.map(mid => members[mid]?.name || 'Unknown');
                            [...orphanNames].sort((a, b) => a.localeCompare(b)).forEach(n => {
                                const hasDep = Object.values(depAll).some(v => v && resolveName(v.memberId) === n && (v.category || 'meal') === 'utility' && v.date && v.date.startsWith(month) && v.amount);
                                if ((rentByName[n] || 0) > 0 || (utilByName[n] || 0) > 0 || (utilPaidBy[n] || 0) > 0 || hasDep) utilNames.push(n);
                            });
                            const utilMemberBalances = utilNames.map(name => {
                                const rent = rentByName[name] || 0;
                                const util = utilByName[name] || 0;
                                const utilDepRaw = Object.values(depAll).filter(v => v && resolveName(v.memberId) === name && v.category === 'utility' && v.date && v.date.startsWith(month)).reduce((s, v) => s + (v.amount || 0), 0);
                                const utilDepBz = utilPaidBy[name] || 0;
                                return { name, balance: utilDepRaw + utilDepBz - rent - util };
                            }).sort((a, b) => a.name.localeCompare(b.name));
                            return utilMemberBalances.length ? `<div class="am-card">
                                <h3>Member balances</h3>
                                <p class="am-sub">Green = in credit · Red = owes (utility deposit – cost share)</p>
                                <div class="am-bal-list">${utilMemberBalances.map(m => {
                                    const maxAbs = Math.max(...utilMemberBalances.map(x => Math.abs(x.balance)), 1);
                                    const pct = Math.abs(m.balance) / maxAbs * 50;
                                    const cls = m.balance >= 0 ? 'am-bal-pos' : 'am-bal-neg';
                                    return `<div class="am-bal-row"><span class="am-bal-name">${this.esc(m.name)}</span><div class="am-bal-bar"><div class="am-bal-fill ${cls}" style="width:${pct}%"></div></div><span class="am-bal-val ${cls}">৳${this.fmtNum(m.balance)}</span></div>`;
                                }).join('')}</div>
                            </div>` : '';
                        })()}
                        <div class="am-card">
                            <h3>Expense per utility trend</h3>
                            <p class="am-sub">${utilRateDiff >= 0 ? '▲' : '▼'} ${Math.abs(utilRateDiff)}% vs last month · ${utilRateDiff >= 0 ? 'costlier' : 'cheaper'}</p>
                            <div class="am-chart-scroll"><canvas id="am-util-rate-chart"></canvas></div>
                        </div>
                        <div class="am-card">
                            <h3>Utility cost by day</h3>
                            <p class="am-sub">৳ ${this.fmtNum(totalUtilBazar)} utility cost across the month</p>
                            <div class="am-chart-scroll"><canvas id="am-util-bz-chart"></canvas></div>
                        </div>
                        ${topUtilItems.length ? `<div class="am-card">
                            <h3>Utility Cost Breakdown</h3>
                            <p class="am-sub">${topUtilItems.length} items</p>
                            <div class="am-top-items">${topUtilItems.map((it, i) => {
                                const pct = it.total / topUtilItems[0].total * 100;
                                const barColors = ['#FFB300','#FF8F00','#F57C00','#E65100','#D84315','#C62828','#AD1457','#6A1B9A'];
                                return `<div class="am-item-row"><span class="am-item-name">${this.esc(it.name)}</span><div class="am-item-bar"><div class="am-item-fill" style="width:${pct}%;background:${barColors[i % barColors.length]}"></div></div><span class="am-item-cost">৳${this.fmtNum(it.total)}</span></div>`;
                            }).join('')}</div>
                        </div>` : ''}
                    </div>

                </div>`;
            const amLabel = document.getElementById('am-month-label');
            if (amLabel) amLabel.textContent = monthLabel;

            setTimeout(() => {
                this.drawRateChart(mealBzByDay, mealsByDay, daysInMonth);
                this.drawBarChart('am-bz-chart', mealBzByDay, daysInMonth, '#FFB300', true);
                this.drawMlChart(mealsByDay, daysInMonth);
                if (mealShare.length) this.drawDonut(mealShare);
                if (utilCostShare.length) this.drawDonut(utilCostShare, 'am-util-donut');
                this.drawUtilBzChart(utilBzByDay, daysInMonth);
                this.drawUtilRateChart(utilBzByDay, daysInMonth, mids.length);
            }, 100);
        } catch (e) {
            console.error('loadMonthly error:', e);
            const page = document.getElementById('page-monthly');
            if (page && !page.children.length) {
                page.innerHTML = `<div class="am-head"><h2>Analysis</h2></div>
                    <div class="am-body"><div class="am-card"><h3>Could not load</h3>
                    <p class="am-sub">Check your connection and open the page again.</p></div></div>`;
            }
        }
    },

    switchAnalysisTab(tab) {
        document.querySelectorAll('.am-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.am-tab-content').forEach(c => c.classList.remove('active'));
        const idx = tab === 'meal' ? 0 : 1;
        document.querySelectorAll('.am-tab')[idx]?.classList.add('active');
        const content = document.getElementById(`am-tab-${tab}`);
        content?.classList.add('active');
        if (content) {
            // The hidden tab reports no scroll size, so centre the day charts
            // again now that they are visible.
            const center = () => content.querySelectorAll('.am-chart-scroll canvas')
                .forEach(cv => this._centerChartOnToday(cv));
            center();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(center);
            setTimeout(center, 60);
        }
    },

    _setupHiDPI(canvas, forcedW, forcedH) {
        const dpr = window.devicePixelRatio || 1;
        let displayW = forcedW || 350;
        let displayH = forcedH || 180;
        canvas.style.width = displayW + 'px';
        canvas.style.height = displayH + 'px';
        canvas.width = Math.round(displayW * dpr);
        canvas.height = Math.round(displayH * dpr);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        return { ctx, w: displayW, h: displayH };
    },

    _drawRoundBar(ctx, x, y, w, h, r) {
        r = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h);
        ctx.lineTo(x, y + h);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
        ctx.fill();
    },

    drawRateChart(bzByDay, mealsByDay, days) {
        // A bar for each day, same style as the other day charts.
        const data = {};
        for (let d = 1; d <= days; d++) {
            const bz = bzByDay[d] || 0;
            const ml = mealsByDay[d] || 0;
            data[d] = ml > 0 ? bz / ml : 0;
        }
        this.drawBarChart('am-rate-chart', data, days, '#1565C0', true);
    },

    drawBarChart(canvasId, data, days, color, isMoney) {
        const c = document.getElementById(canvasId);
        if (!c) return;
        // Same look as the electricity "Usage" chart.
        const vals = [];
        for (let d = 1; d <= days; d++) vals.push(Number(data[d]) || 0);
        const maxV = Math.max(...vals, 1);
        const gStep = this._niceStep(maxV / 4);
        const top = gStep * 4;
        const padL = 14, padR = 14, padT = 58, padB = 30;
        const n = days;
        const SLOT_MIN = 58;
        const h = 280;
        const dpr = window.devicePixelRatio || 1;
        const holder = c.parentElement;
        const avail = (holder ? holder.clientWidth : 0) || 320;
        const w = Math.max(avail, Math.round(n * SLOT_MIN + padL + padR));
        c.style.width = w + 'px';
        c.style.height = h + 'px';
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
        const ctx = c.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const css = getComputedStyle(document.body);
        const txt = css.getPropertyValue('--text').trim() || '#14181f';
        const txt2 = css.getPropertyValue('--text-secondary').trim() || '#8a93a0';
        const grid = css.getPropertyValue('--border').trim() || '#e6e9ef';
        const iw = w - padL - padR, ih = h - padT - padB;
        const slot = iw / Math.max(1, n);
        const bw = Math.min(30, slot * 0.52);
        const y0 = padT + ih;
        const yFor = v => y0 - (Math.max(0, v) / top) * ih;
        const cx = i => padL + slot * (i + 0.5);

        // Open with today's day centred in the horizontal scroll strip.
        c._geom = { padL, slot, days };
        if (!c._seen) {
            c._seen = 1;
            const centerOnToday = () => this._centerChartOnToday(c);
            centerOnToday();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(centerOnToday);
            setTimeout(centerOnToday, 60);
            setTimeout(centerOnToday, 250);
        }

        ctx.textBaseline = 'alphabetic';
        for (let i = 0; i <= 4; i++) {
            const y = yFor(gStep * i);
            ctx.strokeStyle = grid;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(padL, Math.round(y) + 0.5);
            ctx.lineTo(w - padR, Math.round(y) + 0.5);
            ctx.stroke();
        }

        vals.forEach((v, i) => {
            if (!(v > 0)) {
                // No spending that day: a small dot on the baseline, like "No reading".
                ctx.fillStyle = txt2;
                ctx.beginPath();
                ctx.arc(cx(i), y0 - 4, 2.6, 0, Math.PI * 2);
                ctx.fill();
                return;
            }
            const x = cx(i) - bw / 2;
            const y = yFor(v);
            const bh = Math.max(0, y0 - y);
            ctx.fillStyle = color;
            if (bh < 2) {
                ctx.fillRect(x, y0 - 2, bw, 2);
            } else {
                this._roundTopRect(ctx, x, y, bw, bh, 4);
                ctx.fill();
            }
            ctx.fillStyle = txt;
            ctx.font = '600 11.5px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText(isMoney ? '৳' + this._barNum(v) : String(this.fmtNum(v)), cx(i), y - 8);
        });

        ctx.fillStyle = txt2;
        ctx.font = '11.5px sans-serif';
        ctx.textAlign = 'center';
        for (let d = 1; d <= days; d++) ctx.fillText(d, cx(d - 1), h - 11);
        ctx.textAlign = 'left';
    },

    // Centre a day chart on today's date, also after its tab becomes visible.
    _centerChartOnToday(c) {
        if (!c) return;
        const holder = c.parentElement;
        const g = c._geom;
        if (!holder || !g) return;
        const max = holder.scrollWidth - holder.clientWidth;
        if (max <= 0) { holder.scrollLeft = 0; return; }
        const now = new Date();
        const sm = (typeof this.getSelMonth === 'function') ? this.getSelMonth() : null;
        const sameMonth = !sm || (sm.year === now.getFullYear() && sm.month === now.getMonth());
        const day = sameMonth ? now.getDate() : 0;
        if (!day || day > g.days) { holder.scrollLeft = 0; return; }
        const target = g.padL + g.slot * (day - 0.5) - holder.clientWidth / 2;
        holder.scrollLeft = Math.max(0, Math.min(max, target));
    },

    drawUtilBzChart(data, days) {
        this.drawBarChart('am-util-bz-chart', data, days, '#F57C00', true);
    },

    drawMlChart(mealsByDay, days) {
        this.drawBarChart('am-ml-chart', mealsByDay, days, '#26A69A', false);
    },

    drawUtilRateChart(utilBzByDay, days, memberCount) {
        // A bar for each day, same style as the other day charts.
        const data = {};
        for (let d = 1; d <= days; d++) {
            const bz = utilBzByDay[d] || 0;
            data[d] = memberCount > 0 ? bz / memberCount : 0;
        }
        this.drawBarChart('am-util-rate-chart', data, days, '#F57C00', true);
    },

    drawDonut(share, canvasId) {
        const c = document.getElementById(canvasId || 'am-donut');
        if (!c) return;
        const { ctx, w, h } = this._setupHiDPI(c, 160, 160);
        const cx = w / 2, cy = h / 2, r = 58, inner = 34;
        const total = share.reduce((s, m) => s + m.meals, 0);
        const colors = ['#1565C0', '#0d4fb5', '#FFB300', '#2E7D32'];
        let angle = -Math.PI / 2;
        share.forEach((m, i) => {
            const slice = (m.meals / total) * Math.PI * 2;
            ctx.beginPath();
            ctx.arc(cx, cy, r, angle, angle + slice);
            ctx.arc(cx, cy, inner, angle + slice, angle, true);
            ctx.closePath();
            ctx.fillStyle = colors[i % colors.length];
            ctx.fill();
            if (slice > 0.3) {
                const mid = angle + slice / 2;
                const pct = Math.round(m.meals / total * 100);
                ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
                ctx.fillText(pct + '%', cx + Math.cos(mid) * (r + inner) / 2, cy + Math.sin(mid) * (r + inner) / 2 + 4);
            }
            angle += slice;
        });
    },
    copyUid() { if (this.currentUser) navigator.clipboard.writeText(this.currentUser.uid).then(() => this.toast('UID copied!', 'info')); },
    shareMessCode() {
        if (!this.messCode) return;
        const joinUrl = `https://mhasanbogura.github.io/messmanager/?join=${this.messCode}`;
        const _nm = this.messName || 'my mess';
        const text = `🏠 *You're Invited to Join Our Mess!*

Welcome to *${_nm}*! We'd love to have you join our mess and stay connected with everyone.

🔗 *Join via Website:*
${joinUrl}

📲 *Join via App:*
Download and install *Mess Manager*, then enter the Mess ID below.

🔑 *Mess ID:* ${this.messCode}

📥 *Download Mess Manager:*
https://u2l.ai/MessManager

*See you in ${_nm}! 🎉*`;
        if (window.Capacitor?.Plugins?.Share) {
            window.Capacitor.Plugins.Share.share({ title: 'Mess Manager', text }).catch(() => {});
        } else if (navigator.share) {
            navigator.share({ title: 'Mess Manager', text }).catch(() => {});
        } else {
            navigator.clipboard?.writeText(text).then(() => this.toast('Copied!', 'success'));
        }
    },
    sendResetConfirm() {
        const email = this.currentUser?.email;
        if (!email) { this.toast('No email found', 'error'); return; }
        const lang = this._currentLang || 'en';
        const body = document.getElementById('modal-body');
        const msg = lang === 'bn'
            ? `আপনার ইমেইল (${email})-এ পাসওয়ার্ড রিসেট লিংক পাঠানো হবে।\n\nএটি কিছু সময় লাগতে পারে এবং আপনার Spam / Junk ফোল্ডারে পড়তে পারে — সেখানেও চেক করুন।`
            : `A password reset link will be sent to ${email}.\n\nIt can take a few minutes and may land in your Spam / Junk folder — please check there too.`;
        body.innerHTML = `<p style="margin:0;font-size:15px">` + msg.split('\n\n').map((ln, i) => i === 0 ? `<span class="reset-line1">` + ln + `</span>` : `<span style="display:block;color:#d32f2f;font-size:13px;margin-top:10px">` + ln + `</span>`).join('') + `</p><div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">${lang === 'bn' ? 'বাতিল' : 'Cancel'}</button><button class="btn-primary-action" onclick="App.closeModal();App._doResetPassword()">${lang === 'bn' ? 'পাঠান' : 'Send'}</button></div>`;
        document.getElementById('modal-title').textContent = lang === 'bn' ? 'পাসওয়ার্ড রিসেট' : 'Reset Password';
        this.openModal();
        document.getElementById('modal').classList.add('confirm-mode');
    },
    _doResetPassword() {
        if (!this.currentUser?.email) return;
        auth.sendPasswordResetEmail(this.currentUser.email)
            .then(() => this.toast(this._currentLang === 'bn' ? 'রিসেট ইমেইল পাঠানো হয়েছে!' : 'Reset email sent!', 'success'))
            .catch(e => this.toast(this.errText(e), 'error'));
    },
    signOutConfirm() {
        const lang = this._currentLang || 'en';
        const msg = lang === 'bn' ? 'আপনি কি সত্যিই সাইন আউট করতে চান?' : 'Are you sure you want to sign out?';
        const body = document.getElementById('modal-body');
        body.innerHTML = `<p style="margin:0;font-size:15px">${msg}</p><div class="modal-confirm-actions"><button class="btn-cancel" onclick="App.closeModal()">${lang === 'bn' ? 'বাতিল' : 'Cancel'}</button><button class="btn-danger" onclick="App.closeModal();auth.signOut()">${lang === 'bn' ? 'সাইন আউট' : 'Sign out'}</button></div>`;
        document.getElementById('modal-title').textContent = lang === 'bn' ? 'সাইন আউট' : 'Sign out';
        this.openModal();
        document.getElementById('modal').classList.add('confirm-mode');
    },
    signOut() { this._stopMessLive(); auth.signOut(); },

    // ── profile avatar (Google / Gmail account photo) ─────────────
    // The Google account photo is the source of truth. refreshUserProfile()
    // re-reads it on app open, resume and pull-to-refresh, so a picture changed
    // at Google appears on the next refresh instead of staying fixed at the
    // copy Firebase cached when the user signed in (App Store behaviour).
    _profileInitial() {
        const u = this.currentUser || {};
        const name = (u.displayName || u.email || 'U').trim();
        return (name[0] || 'U').toUpperCase();
    },
    _gmailPhotoUrl(u) {
        if (!u) return '';
        if (typeof u.photoURL === 'string' && u.photoURL.trim()) return u.photoURL.trim();
        // Some sessions expose the Google picture only on the provider entry.
        const providers = Array.isArray(u.providerData) ? u.providerData : [];
        const p = providers.find(x => x && typeof x.photoURL === 'string' && x.photoURL.trim());
        return p ? p.photoURL.trim() : '';
    },
    _profilePhotoUrl() {
        const gmail = this._gmailPhotoUrl(this.currentUser);
        if (gmail) return gmail;
        // Accounts without a Google photo keep the picture uploaded earlier.
        const legacy = this._cacheGetGlobal('profilePic');
        return typeof legacy === 'string' ? legacy : '';
    },
    // A Gmail photo URL is re-downloaded on refresh, not served from the
    // long-lived browser/WebView image cache: the `cb` query makes the URL a
    // new cache entry. Google's image CDN ignores the extra parameter.
    _avatarCacheBust(url, bust) {
        if (!bust || !/^https?:/i.test(url)) return url;
        return url + (url.indexOf('?') === -1 ? '?' : '&') + 'cb=' + bust;
    },
    // The avatar picture is one small file per account. Its bytes are kept on
    // the device so an offline launch still shows the picture, and every app
    // load/refresh downloads it again so a new Google photo replaces the old
    // copy instead of sticking until the WebView cache happens to expire.
    _avatarCacheKey() {
        try { return 'mess_avatar_' + (this.myKey() || (this.currentUser && this.currentUser.uid) || 'me'); }
        catch (e) { return 'mess_avatar_me'; }
    },
    _avatarCached() {
        try { return JSON.parse(localStorage.getItem(this._avatarCacheKey()) || 'null'); } catch (e) { return null; }
    },
    _avatarCacheSave(url, dataUrl) {
        if (!dataUrl) return;
        try { localStorage.setItem(this._avatarCacheKey(), JSON.stringify({ url: url || '', dataUrl, ts: Date.now() })); } catch (e) {}
    },
    _cacheAvatarBytes(url, force) {
        if (!url || !/^https?:/i.test(url) || this._offline()) return;
        const cached = this._avatarCached();
        if (!force && cached && cached.dataUrl && cached.url === url) return;
        try {
            fetch(url, { mode: 'cors', cache: 'no-store' })
                .then(r => (r && r.ok ? r.blob() : null))
                .then(blob => {
                    if (!blob) return;
                    const reader = new FileReader();
                    reader.onload = () => {
                        const dataUrl = String(reader.result || '');
                        if (/^data:image\//i.test(dataUrl)) this._avatarCacheSave(url, dataUrl);
                    };
                    reader.readAsDataURL(blob);
                })
                .catch(() => {});
        } catch (e) {}
    },
    // `own` is false for other people's rows: their pictures are downloaded
    // with the same cache-busted URL, but they must not read or replace the one
    // picture saved on the device for my own avatar.
    _applyAvatarPhoto(el, url, initial, bust, own) {
        if (!el) return;
        const base = url || '';
        const key = this._avatarCacheBust(base, bust);
        // The same picture is already on screen (or loading): don't touch it
        // unless a new cache-busted URL (an explicit re-read) was requested.
        if (el._avatarBase === base) {
            if (bust) {
                if (el._avatarUrl === key) return;
            } else if (el._avatarLoaded || el._avatarUrl) {
                return;
            }
        }
        // When only re-downloading the same picture (refresh), keep it on
        // screen until the fresh copy is ready instead of flashing the letter.
        const samePicture = el._avatarBase === base && el._avatarLoaded && !!el.style.backgroundImage;
        el._avatarBase = base;
        el._avatarUrl = key;
        const seq = el._avatarSeq = (el._avatarSeq || 0) + 1;
        if (!samePicture) {
            // The saved copy paints first: on an offline launch the picture
            // still shows instead of falling back to the name letter. The
            // fresh download below replaces it as soon as it decodes.
            const cached = (base && own !== false) ? this._avatarCached() : null;
            const cachedData = cached && cached.dataUrl ? cached.dataUrl : '';
            if (cachedData) {
                el._avatarUrl = cachedData;
                el._avatarLoaded = true;
                el.style.backgroundImage = `url("${cachedData}")`;
                el.style.backgroundSize = 'cover';
                el.style.backgroundPosition = 'center';
                el.style.backgroundRepeat = 'no-repeat';
                el.style.color = 'transparent';
                el.textContent = '';
            } else {
                // Keep the initial visible until the picture has actually
                // decoded, so a slow or failed download never leaves an empty
                // square.
                el.textContent = initial;
                el.style.backgroundImage = '';
                el.style.backgroundSize = '';
                el.style.backgroundPosition = '';
                el.style.backgroundRepeat = '';
                el.style.color = '';
            }
        }
        if (!key) { el._avatarLoaded = true; return; }
        const apply = src => {
            if (el._avatarSeq !== seq) return;
            el._avatarUrl = src;
            el._avatarLoaded = true;
            el.style.backgroundImage = `url("${src}")`;
            el.style.backgroundSize = 'cover';
            el.style.backgroundPosition = 'center';
            el.style.backgroundRepeat = 'no-repeat';
            el.style.color = 'transparent';
            el.textContent = '';
        };
        const img = new Image();
        img.onload = () => {
            apply(key);
            // Save the picture the server just sent, so the next launch (or the
            // next offline open) has it on the device.
            if (own !== false) this._cacheAvatarBytes(base, true);
        };
        img.onerror = () => {
            if (el._avatarSeq !== seq) return;
            el._avatarLoaded = false;
            el._avatarUrl = '';
            if (key === base) return;
            // Offline or the cache-busted copy was refused: show the plain URL,
            // which may already be cached on the device.
            const fallback = new Image();
            fallback.onload = () => apply(base);
            fallback.onerror = () => { el._avatarLoaded = false; };
            fallback.src = base;
        };
        img.src = key;
    },
    _applyMyAvatar(bust) {
        const initial = this._profileInitial();
        const url = this._profilePhotoUrl();
        this._applyAvatarPhoto(document.getElementById('dash-avatar'), url, initial, bust);
        this._applyAvatarPhoto(document.getElementById('prof-avatar'), url, initial, bust);
    },
    async refreshUserProfile(force) {
        const user = auth.currentUser || this.currentUser;
        if (!user) return;
        const now = Date.now();
        let reloaded = false;
        // onResume + the first paint both ask for a refresh; debounce the
        // duplicate while still letting pull-to-refresh force a fresh read.
        if (force || now - (this._lastProfileRefreshAt || 0) >= 2000) {
            this._lastProfileRefreshAt = now;
            try {
                if (this._online() && typeof user.reload === 'function') {
                    await user.reload();
                    reloaded = true;
                }
            } catch (e) { /* offline or token issue: keep the saved profile */ }
            this.currentUser = auth.currentUser || user;
        }
        // Only force a fresh image download when the profile was really re-read.
        this._applyMyAvatar(reloaded ? now : 0);
        // Every profile refresh (app open, resume, pull-to-refresh) replaces
        // the saved copy too, so the picture shown offline is never the one
        // from an old session.
        this._cacheAvatarBytes(this._profilePhotoUrl(), true);
        const u = this.currentUser || user;
        const name = u.displayName || 'User';
        const dashName = document.getElementById('dash-username');
        if (dashName) dashName.textContent = name;
        const profName = document.getElementById('prof-name');
        if (profName) profName.textContent = name;
        const profEmail = document.getElementById('prof-email');
        if (profEmail) profEmail.textContent = u.email || '-';
        this._syncGmailPhoto(u);
    },
    _syncGmailPhoto(user) {
        // Mirror the photo URL onto the account record so the People list can
        // show the same Gmail picture to the other mess members.
        if (!user || this._offline()) return;
        const key = this._keyFor(user);
        const photo = this._gmailPhotoUrl(user);
        if (!key || !photo || this._syncedGmailPhoto === photo) return;
        db.ref(`users/${key}/photoURL`).set(photo).then(() => {
            this._syncedGmailPhoto = photo;
        }).catch(() => {});
    },
    setProfilePic(dataUrl) {
        if (!dataUrl || typeof dataUrl !== 'string') return;
        this._cacheSetGlobal('profilePic', dataUrl);
        const initial = this._profileInitial();
        ['prof-avatar', 'dash-avatar'].forEach(id =>
            this._applyAvatarPhoto(document.getElementById(id), dataUrl, initial));
    },

    changeProfilePicture() {
        this._hintOffline();
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.style.position = 'fixed';
        input.style.left = '-9999px';
        input.onchange = async (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (file.size > 2 * 1024 * 1024) { this.toast('Image must be under 2MB', 'error'); return; }
            try {
                const reader = new FileReader();
                reader.onload = async (ev) => {
                    const dataUrl = ev.target.result;
                    const uid = this.myKey();
                    const messId = this.messId || 'default';
                    await db.ref(`users/${this.myKey()}/profilePicture`).set(dataUrl);
                    await db.ref(`messes/${messId}/members/${this.myKey()}/photo`).set(dataUrl);
                    this.setProfilePic(dataUrl);
                    this.toast('Profile picture updated!', 'success');
                };
                reader.readAsDataURL(file);
            } catch (e) { this.toast(this.errText(e), 'error'); }
            document.body.removeChild(input);
        };
        document.body.appendChild(input);
        input.click();
    },
    deleteAccount() {
        if (!this.currentUser) return;
        const isGoogle = (this.currentUser.providerData || []).some(p => p.providerId === 'google.com');
        const body = document.getElementById('modal-body');
        if (isGoogle) {
            body.innerHTML = `<p style="margin:0 0 16px;font-size:15px">This will permanently delete your account and all data. Sign in with Google to confirm.</p>
                <div class="modal-confirm-actions">
                    <button id="confirm-no" class="btn-cancel">Cancel</button>
                    <button id="confirm-yes" class="btn-danger">Sign in & Delete</button>
                </div>`;
        } else {
            body.innerHTML = `<p style="margin:0 0 16px;font-size:15px">This will permanently delete your account and all data. Enter your password to confirm.</p>
                <input id="delete-pw" type="password" placeholder="Password" style="width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:8px;font-size:14px;margin-bottom:16px;box-sizing:border-box">
                <div class="modal-confirm-actions">
                    <button id="confirm-no" class="btn-cancel">Cancel</button>
                    <button id="confirm-yes" class="btn-danger">Delete Account</button>
                </div>`;
        }
        document.getElementById('modal-title').textContent = 'Delete Account';
        document.getElementById('modal-overlay').classList.add('active');
        document.getElementById('confirm-no').onclick = () => document.getElementById('modal-overlay').classList.remove('active');
        document.getElementById('confirm-yes').onclick = async () => {
            document.getElementById('modal-overlay').classList.remove('active');
            try {
                if (!isGoogle) {
                    const pw = (document.getElementById('delete-pw') || {}).value || '';
                    if (!pw) { this.toast('Enter your password', 'error'); return; }
                    const cred = firebase.auth.EmailAuthProvider.credential(this.currentUser.email, pw);
                    await this.currentUser.reauthenticateWithCredential(cred);
                } else {
                    const p = new firebase.auth.GoogleAuthProvider();
                    await this.currentUser.reauthenticateWithPopup(p);
                }
                const uid = this.myKey();
                const messSnap = await db.ref(`users/${uid}/messes`).once('value');
                const messes = messSnap.val() || {};
                const updates = {};
                Object.keys(messes).forEach(mid => {
                    updates[`messes/${mid}/members/${uid}`] = null;
                    updates[`messes/${mid}/permissions/${uid}`] = null;
                });
                updates[`users/${uid}`] = null;
                if (this.currentUser && this.currentUser.uid !== uid) updates[`users/${this.currentUser.uid}`] = null;
                await db.ref().update(updates);
                await this.currentUser.delete();
                this.toast('Account deleted', 'success');
            } catch (e) { this.toast(this.errText(e), 'error'); }
        };
    },
    showConfirm(title, msg, cb) {
        const body = document.getElementById('modal-body');
        body.innerHTML = `<p style="margin:0;font-size:15px">${msg}</p>
            <div class="modal-confirm-actions">
                <button id="confirm-no" class="btn-cancel">Cancel</button>
                <button id="confirm-yes" class="btn-danger">Confirm</button>
            </div>`;
        document.getElementById('modal-title').textContent = title;
        document.getElementById('modal-overlay').classList.add('active');
        document.getElementById('confirm-yes').onclick = () => { document.getElementById('modal-overlay').classList.remove('active'); cb(true); };
        document.getElementById('confirm-no').onclick = () => { document.getElementById('modal-overlay').classList.remove('active'); cb(false); };
    },
    openModal() { const m = document.getElementById('modal'); m.classList.remove('confirm-mode', 'mm-pick-modal', 'rename-mode', 'notice-mode'); document.getElementById('modal-overlay').classList.add('active'); },
    closeModal() { this._elecDetailsOpen = false; try { this.nameSuggestHide(); } catch (e) {} document.getElementById('modal-overlay').classList.remove('active'); },
    openDialog(title, bodyHtml, actions = [], canClose = true) {
        document.getElementById('dlg').classList.remove('dlg-update');
        document.getElementById('dlgTitle').textContent = title;
        document.getElementById('dlgBody').innerHTML = bodyHtml;
        document.getElementById('dlgActions').innerHTML = actions.map(a => {
            let extra = a.cls || 'secondary';
            if (a.cls === '' || a.cls === 'primary') extra = 'primary primary-action';
            else if (a.cls === 'danger') extra = 'danger danger-action';
            return `<button class="btn ${extra}" data-act="${a.key}">${this.esc(a.label)}</button>`;
        }).join('');
        document.getElementById('dlg').hidden = false;
        document.getElementById('dlgActions').onclick = ev => {
            const btn = ev.target.closest('[data-act]'); if (!btn) return;
            const act = actions.find(a => a.key === btn.dataset.act);
            if (act && act.fn) act.fn(btn);
        };
        const dlg = document.getElementById('dlg');
        dlg.onclick = e => { if (canClose && e.target.id === 'dlg') this.closeDialog(); };
    },
    closeDialog() {
        // Block dismissal while the forced update dialog is showing — the only
        // way out is the Update button (same as Meter Manager).
        if (this._updatingForUpdate) return;
        document.getElementById('dlg').hidden = true;
    },

    /* ---------- app update · Google Drive scan (same flow as Meter Manager) ---------- */

    // Folder where the release APKs live (the "Android" subfolder of the store).
    _driveFolderId: '1jruC0NSqZjxHVJ6IkgoLDt7TIgbV9o1h',
    _driveApiKey: 'AIzaSyAX7T6Vd75LnhQg15IydOLEYqjfGUT8TO8',
    // Forced-update flag: blocks closeDialog(), backdrop clicks and the back button.
    _updatingForUpdate: false,

    /* True inside the Android app (Capacitor shell), false in a browser/PWA —
       window.Capacitor only exists when the native shell injects it. */
    _isNativeApp() {
        return !!(window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform());
    },

    async updateVersionLabel() {
        try {
            const info = await window.Capacitor?.Plugins?.App?.getInfo?.();
            if (!info) return;
            const txt = 'Version ' + info.version + ' (build ' + info.build + ')';
            document.querySelectorAll('[data-lang-key="prof_version"]').forEach(el => { el.textContent = txt; });
        } catch (e) { /* ignore */ }
    },

    /* Current installed build (versionCode) — read from the native package info
       and the profile version string, taking the highest value so a stale source
       (e.g. a page string not yet refreshed right after an update) can never make
       the app think it is older than it really is. */
    async _currentBuild() {
        let best = 0;
        try {
            const info = await window.Capacitor?.Plugins?.App?.getInfo?.();
            if (info && info.build) best = Math.max(best, parseInt(info.build, 10) || 0);
        } catch (e) { /* fall through */ }
        const m = (document.querySelector('[data-lang-key="prof_version"]')?.textContent || '')
            .match(/build\s+(\d+)/i);
        if (m) best = Math.max(best, parseInt(m[1], 10) || 0);
        return best;
    },

    /* Scans the Drive release folder and resolves with
       { ok, available, latestName, downloadUrl, fileId, error }. */
    async _scanDriveForUpdate() {
        const url = `https://www.googleapis.com/drive/v3/files?q='${this._driveFolderId}'+in+parents+and+trashed=false&fields=files(id,name)&pageSize=50&orderBy=modifiedTime+desc&key=${this._driveApiKey}`;
        try {
            const response = await fetch(url);
            const data = await response.json();
            if (data.error) return { ok: false, error: data.error.message || 'Drive error' };
            const files = data.files || [];

            const current = await this._currentBuild();
            let latest = null, latestVersion = '', maxBuild = 0;

            files.forEach(file => {
                if (!file.name.endsWith('.apk')) return;
                if (file.name.indexOf('Mess Manager') !== 0) return; // only this app
                const m = file.name.match(/build_(\d+)/);
                if (!m) return;
                const build = parseInt(m[1], 10);
                if (build > maxBuild) {
                    maxBuild = build;
                    latest = file;
                    // "Mess Manager_com.mahmuduls.messmanager_v1.6.4_build_747.apk" → "1.6.4"
                    const vm = file.name.match(/_v(\d[\d.]*)_build_\d+/);
                    latestVersion = vm ? vm[1] : '';
                }
            });

            if (!latest) return { ok: true, available: false };

            const available = maxBuild > current;
            return {
                ok: true,
                available,
                build: maxBuild,
                current,
                version: latestVersion,
                // Show the version number (e.g. "1.6.4"), not the build number.
                latestName: latestVersion || `Build ${maxBuild}`,
                fileId: latest.id,
                fileName: latest.name,
                downloadUrl: `https://www.googleapis.com/drive/v3/files/${latest.id}?alt=media&key=${this._driveApiKey}`
            };
        } catch (e) {
            return { ok: false, error: (e && e.message) || 'network error' };
        }
    },

    /* Boot check — shows the forced popup when a newer build exists on Drive.
       App-only: browsers/PWA can't install an APK, so the web build never
       auto-shows the update dialog (Settings → Update App still works there). */
    async checkAppUpdate() {
        if (this._updatingForUpdate) return;
        if (!this._isNativeApp()) return;
        if (localStorage.getItem('mess_auto_update') === '0') return;
        const info = await this._scanDriveForUpdate();
        if (info && info.ok) { this._saveUpdateState(info); this._setUpdateRowState(info.available); }
        if (info && info.ok && info.available) this.showForcedUpdatePopup(info);
    },

    /* Settings "Update App" row: toast "checking" → scan → popup / latest toast. */
    async checkUpdate() {
        if (this._updatingForUpdate) return;
        this.toast('Checking for updates...', 'info');
        const info = await this._scanDriveForUpdate();
        if (info && info.ok) { this._saveUpdateState(info); this._setUpdateRowState(info.available); }
        if (info && info.ok && info.available) {
            this.showForcedUpdatePopup(info);
        } else if (info && info.ok) {
            this.toast('You are using the latest version', 'success');
        } else {
            this.toast('Update check failed: ' + ((info && info.error) || 'unknown error'), 'error');
        }
    },

    /* Update dialog — shown when a newer build exists. Inside the app it is
       forced (non-dismissible; Update is the only way out). On the web the same
       dialog is dismissible and its Update button just downloads the APK in the
       browser — force mode is app-only, browsers can't install an APK. */
    showForcedUpdatePopup(info) {
        // Prevent duplicate popups
        if (document.getElementById('dlg').hidden === false) return;

        const forced = this._isNativeApp();
        if (forced) this._updatingForUpdate = true;

        this.openDialog(
            '',
            `<div class="body-text" style="text-align:center; padding: 0;">
               <img src="app-icon.png" style="width: 34px; height: 34px; margin: 0 auto 4px auto; display: block; border-radius: 8px;">
               <p class="body-text" style="margin: 0; font-size: 15px; font-weight: bold;">Update Available</p>
               <p class="body-text" style="margin: 2px 0 2px 0; font-size: 12.5px; color: #64748b;">A new version (${this.esc(info.latestName || '')}) is available.</p>
             </div>`,
            [{
                key: 'update',
                label: 'Update',
                cls: 'primary',
                fn: (btn) => {
                    this._styleUpdateButton(btn);
                    if (forced) {
                        btn.textContent = 'Downloading... 0%';
                        this.startUpdateDownload(info, percent => {
                            btn.textContent = percent < 100 ? `Downloading... ${percent}%` : 'Installing...';
                        });
                    } else {
                        // Browser: start the APK download, then get out of the way.
                        try { location.href = info.downloadUrl; } catch (e) {}
                        this.closeDialog();
                        this.toast('Download started — open the file to install', 'info');
                    }
                }
            }],
            !forced // canClose = false only in the app → backdrop click does nothing
        );

        document.getElementById('dlg').classList.add('dlg-update');

        // Force button to be full width blue in CSS
        setTimeout(() => {
            const btn = document.querySelector('#dlgActions .primary-action');
            if (btn) this._styleUpdateButton(btn);
        }, 50);
    },

    _styleUpdateButton(btn) {
        btn.style.width = '100%';
        btn.style.display = 'block';
        btn.style.margin = '0';
        btn.style.padding = '10px 14px';
        btn.style.borderRadius = '12px';
        btn.style.backgroundColor = '#2563eb';
        btn.style.color = '#ffffff';
        btn.style.border = 'none';
    },

    startUpdateDownload(info, progressCb) {
        if (window.AndroidBridge && typeof window.AndroidBridge.downloadAndInstall === 'function') {
            window.AndroidBridge.downloadAndInstall(info.downloadUrl);

            // Poll native download progress: <100 → Downloading... x%, 100 → Installing...
            if (this._updateProgressTimer) clearInterval(this._updateProgressTimer);
            const poll = () => {
                let p = 100;
                try {
                    if (window.AndroidBridge && typeof window.AndroidBridge.getDownloadProgress === 'function') {
                        p = parseInt(window.AndroidBridge.getDownloadProgress(), 10) || 0;
                    }
                } catch (e) { p = 100; }
                if (progressCb) progressCb(p);
                if (p >= 100) clearInterval(this._updateProgressTimer);
            };
            this._updateProgressTimer = setInterval(poll, 500);
            poll();
        } else {
            try { location.href = info.downloadUrl; } catch (e) {}
            if (progressCb) progressCb(100);
        }
    },


    esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; },

    toast(msg, type = 'info', cls = '') {
        const c = document.getElementById('toast-container');
        // A write can hint from both the write helper and its caller; never
        // stack the same message on screen twice.
        if (c && Array.from(c.children).some(el => el.textContent === msg)) return;
        const t = document.createElement('div');
        t.className = ('toast ' + type + (cls ? ' ' + cls : '')).trim();
        if (cls && cls.indexOf('toast-perm') > -1) {
            const span = document.createElement('span');
            span.className = 'perm-msg';
            span.textContent = msg;
            t.appendChild(span);
        } else {
            t.textContent = msg;
        }
        c.appendChild(t);
        this._toastPosition(c);
        setTimeout(() => { t.style.opacity = '0'; t.style.transform = 'translateY(10px)'; setTimeout(() => t.remove(), 300); }, 3000);
    },

    _toastPosition(c) {
        c.classList.remove('above-footer');
        c.style.left = ''; c.style.right = ''; c.style.bottom = '';
        const page = this.currentPage;
        if (!page) return;
        const btn = document.querySelector('#page-' + page + ' .aam-footer .aam-save-btn')
            || document.querySelector('#page-' + page + ' .abazar-fab')
            || document.querySelector('#page-' + page + ' .anotice-fab')
        if (!btn) return;
        const pageEl = document.getElementById('page-' + page);
        const r = btn.getBoundingClientRect();
        // clientWidth/clientHeight exclude the classic scrollbars, which
        // getBoundingClientRect() already excludes too - window.inner* would
        // over-measure and leave the toast ~15px short of the button's right edge.
        const cw = document.documentElement.clientWidth || window.innerWidth;
        const ch = document.documentElement.clientHeight || window.innerHeight;
        // While the page runs its fadeIn transform, its fixed children report a
        // page-relative rect (a tiny top) which would fling the toast to the top
        // of the screen - wait for the animation, then measure again. The top-half
        // check is the belt-and-braces version of the same idea.
        const animating = !!(pageEl && pageEl.getAnimations &&
            pageEl.getAnimations().some(a => a.playState === 'running'));
        if (animating || !r.width || !r.height || r.top < ch * 0.4) {
            if (!c._posRetry && c.firstChild) {
                c._posRetry = true;
                setTimeout(() => { c._posRetry = false; if (c.isConnected && c.firstChild) this._toastPosition(c); }, 350);
            }
            return;
        }
        c._posRetry = false;
        c.classList.add('above-footer');
        // The same single gap that separates content, Add button and bottom
        // bar (--g-btm, 9px phones / 21px desktop) goes between button and toast.
        const g = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--g-btm')) || 9;
        // A compact Add pill is too narrow to align a toast to; keep the
        // container's default insets and only lift the toast above the button.
        if (r.width >= 220) {
            c.style.left = Math.round(r.left) + 'px';
            c.style.right = Math.round(cw - r.right) + 'px';
        }
        c.style.bottom = Math.round(ch - r.top + g) + 'px';
    },

    _measureBottomBar() {
        try {
            const ch = document.documentElement.clientHeight;
            if (!ch) return;
            const nav = document.querySelector('.bottom-nav');
            const abn = document.querySelector('.abn-bottom');
            const bar = (nav && nav.offsetHeight > 0) ? nav : ((abn && abn.offsetHeight > 0) ? abn : null);
            if (!bar) return;
            const top = bar.getBoundingClientRect().top;
            if (top > 0 && top <= ch) {
                document.documentElement.style.setProperty('--nav-top', (Math.round((ch - top) * 100) / 100) + 'px');
            }
        } catch (e) { /* ignore */ }
    }
};

document.addEventListener('DOMContentLoaded', () => App.init());







