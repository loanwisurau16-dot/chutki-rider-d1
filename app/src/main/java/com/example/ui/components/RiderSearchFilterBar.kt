package com.example.ui.components

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun RiderSearchFilterBar(
    searchValue: String,
    onSearchChange: (String) -> Unit,
    searchPlaceholder: String,
    selectedFilter: String,
    filterOptions: List<Pair<String, String>>,
    onFilterChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    testTag: String = "rider_search_filter"
) {
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        OutlinedTextField(
            value = searchValue,
            onValueChange = onSearchChange,
            modifier = Modifier.fillMaxWidth().testTag("${testTag}_search"),
            singleLine = true,
            leadingIcon = { Icon(Icons.Default.Search, contentDescription = null) },
            placeholder = { Text(searchPlaceholder, fontSize = 13.sp) },
            shape = RoundedCornerShape(12.dp)
        )
        if (filterOptions.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                filterOptions.forEach { (value, label) ->
                    FilterChip(
                        selected = selectedFilter == value,
                        onClick = { onFilterChange(value) },
                        label = { Text(label, fontSize = 12.sp) },
                        modifier = Modifier.testTag("${testTag}_filter_${value.lowercase()}")
                    )
                }
            }
        }
    }
}
