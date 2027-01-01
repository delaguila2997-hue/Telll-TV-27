package com.delaguilacorp.telltv;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(CreatorStatusPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
