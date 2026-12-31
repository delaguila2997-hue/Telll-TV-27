package com.delaguilacorp.telltv;

import com.getcapacitor.BridgeActivity;
import android.content.Intent;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(MasterBubblePlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Remove the overlay as soon as the user returns to Tell TV.
        stopService(new Intent(this, MasterBubbleService.class));
    }
}
